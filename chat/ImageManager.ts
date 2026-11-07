import {
    App,
    TFile,
    Notice,
    WorkspaceLeaf,
    Modal,
    arrayBufferToBase64,
    ButtonComponent,
    MarkdownView,
    Editor,
    setIcon
} from 'obsidian';

// Define the shape of the global ExcalidrawAutomate object
// We only define the methods we strictly use to avoid TS errors
interface ExcalidrawAutomate {
    setView(view: any): void;
    createPNG(
        elements: any[], 
        scale: number, 
        exportSettings: { withBackground: boolean; withTheme: boolean }
    ): Promise<Blob | null>;
}

// Expose it on the window object
declare global {
    interface Window {
        ExcalidrawAutomate?: ExcalidrawAutomate;
    }
}

export class ImageManager {
    app: App;
    
    // Capture State for PDF/Screen
    private selectionOverlay: HTMLElement | null = null;
    private selectionDiv: HTMLElement | null = null;
    private isSelecting = false;
    private isDragging = false;
    private startX = 0;
    private startY = 0;
    private activePdfLeaf: WorkspaceLeaf | null = null;
    
    // Promise resolver for screen capture
    private resolveCapture: ((value: string | null) => void) | null = null;

    // [FIX] Store the bound keydown handler so removeEventListener actually works
    private boundOnKeyDown: ((e: KeyboardEvent) => void) | null = null;

    constructor(app: App) {
        this.app = app;
    }

    /**
     * Main Entry Point: Determines which strategy to use based on the active view.
     */
    async acquireImage(editor?: Editor): Promise<string | null> {
        const leaf = this.app.workspace.activeLeaf;
        
        if (!leaf || !leaf.view) {
            new Notice("No active view found.");
            return null;
        }

        const viewType = leaf.view.getViewType();

        // 1. PDF View -> Screen Capture UI
        if (viewType === 'pdf') {
            new Notice("Draw a box around the text/image to capture.");
            this.activePdfLeaf = leaf;
            return await this.capturePdfSelection();
        } 
        // 2. Markdown View -> Local Images or Vault Search
        else if (viewType === 'markdown') {
            if (editor) {
                const view = leaf.view as MarkdownView;
                return await this.handleMarkdownImageSelection(view);
            } else {
                return await this.handleMarkdownImageSelection(leaf.view as MarkdownView);
            }
        }
        // 3. Excalidraw View -> Smart SVG/PNG Export
        else if (viewType === 'excalidraw') {
            return await this.acquireImageFromExcalidraw();
        }
        // 4. Default -> Vault Search
        else {
            return await this.pickImageFromVault();
        }
    }

    // =========================================================================
    //  EXCALIDRAW INTEGRATION (ROBUST)
    // =========================================================================

async acquireImageFromExcalidraw(): Promise<string | null> {
    const leaf = this.app.workspace.activeLeaf;
    if (!leaf || leaf.view.getViewType() !== 'excalidraw') {
        return null;
    }

    // 1. Get ExcalidrawAutomate API (defensive check)
    const ea = window.ExcalidrawAutomate;
    if (!ea) {
        new Notice('❌ ExcalidrawAutomate not found. Enable the Excalidraw plugin.', 4000);
        return null;
    }

    // 2. Access INNER Excalidraw view component (critical fix)
    // @ts-ignore - Access inner view structure safely
    const excalidrawView = leaf.view;
    let innerView: any = null;
    
    // Try multiple access paths (handles official plugin + Excalidraw++)
    if (excalidrawView?.excalidrawRef?.current) {
        innerView = excalidrawView.excalidrawRef.current;
    } else if (excalidrawView?.view?.excalidrawRef?.current) {
        innerView = excalidrawView.view.excalidrawRef.current;
    } else if (excalidrawView?.excalidrawAPI?.getSceneElements) {
        // Fallback: Use API directly without setView (some versions work without it)
        innerView = excalidrawView;
    }

    if (!innerView) {
        console.warn('Could not access inner Excalidraw view component');
        // Proceed without setView() - some versions tolerate this
    } else {
        try {
            // CRITICAL FIX: Pass INNER view component to setView()
            if (typeof ea.setView === 'function') {
                ea.setView(innerView);
            }
        } catch (error) {
            console.warn('setView() failed - proceeding without view context:', error);
        }
    }

    // 3. Get scene elements (handle API variance)
    let allElements: any[] = [];
    try {
        // @ts-ignore
        const sceneData = excalidrawView.excalidrawAPI?.getSceneElements?.();
        
        if (Array.isArray(sceneData)) {
            allElements = sceneData; // Direct array (older APIs)
        } else if (sceneData?.elements && Array.isArray(sceneData.elements)) {
            allElements = sceneData.elements; // Modern object structure
        }
    } catch (error) {
        console.warn('getSceneElements() failed:', error);
    }

    // 4. Get selection state
    let selectedIds: Record<string, boolean> = {};
    try {
        // @ts-ignore
        const appState = excalidrawView.excalidrawAPI?.getAppState?.() || {};
        selectedIds = appState.selectedElementIds || {};
    } catch (error) {
        console.warn('getAppState() failed:', error);
    }

    // 5. Filter elements (selected first, then fallback to all non-deleted)
    let targetElements = allElements.filter((el: any) => 
        el && !el.isDeleted && selectedIds[el.id]
    );

    if (targetElements.length === 0) {
        targetElements = allElements.filter((el: any) => el && !el.isDeleted);
    }

    if (targetElements.length === 0) {
        new Notice('⚠️ No elements to capture (canvas empty).', 3000);
        return null;
    }

    // 6. ATTEMPT 1: Export via ExcalidrawAutomate (with error isolation)
    try {
        const pngBlob = await this.safeCreatePNG(ea, targetElements);
        if (pngBlob) return await this.blobToBase64(pngBlob);
        console.warn('createPNG() returned null blob');
    } catch (error) {
        console.error('ExcalidrawAutomate export failed:', error);
        // FALL THROUGH to fallback methods
    }

    // 7. ATTEMPT 2: Fallback to canvas screenshot (universal)
    new Notice('⚠️ Using fallback capture method...', 2000);
    return await this.fallbackCanvasCapture(excalidrawView);
}

// =================================================================================================
//  SAFE EXPORT WRAPPER (isolates Excalidraw plugin bugs)
// =================================================================================================
private async safeCreatePNG(ea: any, elements: any[]): Promise<Blob | null> {
    // Create isolated context to prevent plugin state corruption
    try {
        // Clone elements to avoid mutation side effects
        const clonedElements = JSON.parse(JSON.stringify(elements));
        
        // [FIX] Removed dangerous String.prototype.match override.
        // Overriding a global prototype is unsafe — it affects ALL JavaScript
        // running in the same process (Obsidian core, other plugins, etc.),
        // even within the try/finally window. If the .match() crash is
        // caused by Excalidraw passing non-string values internally, we
        // instead pre-sanitize the cloned elements to ensure all string
        // fields are actual strings.
        this.sanitizeElementStrings(clonedElements);
        
        return await ea.createPNG(
            clonedElements,
            2, // High DPI
            { withBackground: true, withTheme: true }
        );
    } catch (error) {
        console.error('Safe createPNG wrapper failed:', error);
        return null;
    }
}

/**
 * [FIX] Recursively sanitize cloned elements to ensure all values that
 * might be passed to .match() are actual strings. This prevents the
 * Excalidraw internal crash without polluting global prototypes.
 */
private sanitizeElementStrings(elements: any[]): void {
    for (const el of elements) {
        if (!el || typeof el !== 'object') continue;
        for (const key of Object.keys(el)) {
            const val = el[key];
            if (val !== null && val !== undefined && typeof val !== 'string' && typeof val !== 'object' && typeof val !== 'number' && typeof val !== 'boolean') {
                el[key] = String(val);
            }
            if (Array.isArray(val)) {
                this.sanitizeElementStrings(val);
            }
        }
    }
}

// =================================================================================================
//  UNIVERSAL FALLBACK: Direct canvas capture (works even when EA fails)
// =================================================================================================
private async fallbackCanvasCapture(excalidrawView: any): Promise<string | null> {
    try {
        // Find the actual canvas element rendered by Excalidraw
        const container = excalidrawView?.containerEl;
        if (!container) throw new Error('No container element');

        // Target the main rendering canvas (Excalidraw uses multiple canvases)
        const canvases = container.querySelectorAll('canvas');
        let targetCanvas: HTMLCanvasElement | null = null;
        
        // Prefer the largest canvas (usually the main scene)
        for (const canvas of Array.from(canvases)) {
            if (canvas.width > 100 && canvas.height > 100) {
                targetCanvas = canvas as HTMLCanvasElement;
                break;
            }
        }

        if (!targetCanvas) {
            // Last resort: screenshot the entire view container
            return await this.rasterizeElement(container);
        }

        // Direct canvas read (fastest, highest quality)
        const dataUrl = targetCanvas.toDataURL('image/png', 0.95);
        return dataUrl.split(',')[1]; // Raw base64

    } catch (error) {
        console.error('Fallback canvas capture failed:', error);
        new Notice('❌ All Excalidraw capture methods failed.', 4000);
        return null;
    }
}

// =================================================================================================
//  UTILITY: Rasterize any DOM element to base64 PNG
// =================================================================================================
private async rasterizeElement(element: HTMLElement): Promise<string | null> {
    try {
        const rect = element.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) return null;

        const canvas = document.createElement('canvas');
        const scale = window.devicePixelRatio || 1;
        canvas.width = rect.width * scale;
        canvas.height = rect.height * scale;
        
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        // Fill background (Excalidraw is often transparent)
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // [FIX] Canvas drawImage() only accepts HTMLImageElement,
        // HTMLCanvasElement, HTMLVideoElement, or ImageBitmap.
        // Drawing an arbitrary HTMLElement ALWAYS throws TypeError.
        // Instead, find actual renderable children (canvas/img) inside
        // the container and composite those onto our canvas.
        const renderables = element.querySelectorAll('canvas, img, video');
        let drewAny = false;

        for (const child of Array.from(renderables)) {
            const childRect = child.getBoundingClientRect();
            // Skip tiny or invisible elements
            if (childRect.width < 1 || childRect.height < 1) continue;

            const destX = Math.max(0, childRect.left - rect.left) * scale;
            const destY = Math.max(0, childRect.top - rect.top) * scale;
            const destW = childRect.width * scale;
            const destH = childRect.height * scale;

            try {
                ctx.save();
                if (child instanceof HTMLCanvasElement || child instanceof HTMLImageElement || child instanceof HTMLVideoElement) {
                    ctx.drawImage(child, destX, destY, destW, destH);
                    drewAny = true;
                }
                ctx.restore();
            } catch (e) {
                console.warn('Failed to draw child element:', e);
            }
        }

        if (!drewAny) {
            // [FIX] As a last resort, try the SVG foreignObject approach
            // which can rasterize arbitrary DOM content (same-origin only)
            const svgData = await this.rasterizeViaForeignObject(element, rect, scale);
            if (svgData) return svgData;
            return null;
        }

        const dataUrl = canvas.toDataURL('image/png', 0.85);
        return dataUrl.split(',')[1];

    } catch (error) {
        console.error('Element rasterization failed:', error);
        return null;
    }
}

/**
 * [FIX] Last-resort DOM rasterization using SVG foreignObject.
 * This approach serializes the DOM into an SVG, renders it onto
 * a canvas, and returns the base64 PNG data. Works for same-origin
 * content only; cross-origin images will be blocked by the browser.
 */
private async rasterizeViaForeignObject(
    element: HTMLElement,
    rect: DOMRect,
    scale: number
): Promise<string | null> {
    try {
        const width = rect.width;
        const height = rect.height;

        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', String(width * scale));
        svg.setAttribute('height', String(height * scale));
        svg.setAttribute('xmlns', svgNS);

        const fo = document.createElementNS(svgNS, 'foreignObject');
        fo.setAttribute('width', '100%');
        fo.setAttribute('height', '100%');
        fo.setAttribute('transform', `scale(${scale})`);

        // Clone the element for serialization
        const clone = element.cloneNode(true) as HTMLElement;
        // Inline critical styles to ensure visibility in SVG context
        clone.style.background = clone.style.background || 'white';
        clone.style.color = clone.style.color || 'black';

        fo.appendChild(clone);
        svg.appendChild(fo);

        const serializer = new XMLSerializer();
        const svgString = serializer.serializeToString(svg);
        const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(svgBlob);

        const img = new Image();
        img.crossOrigin = 'anonymous';

        const loaded = await new Promise<HTMLImageElement | null>((resolve) => {
            img.onload = () => resolve(img);
            img.onerror = () => resolve(null);
            img.src = url;
        });

        URL.revokeObjectURL(url);

        if (!loaded) return null;

        const canvas = document.createElement('canvas');
        canvas.width = width * scale;
        canvas.height = height * scale;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(loaded, 0, 0, canvas.width, canvas.height);

        const dataUrl = canvas.toDataURL('image/png', 0.85);
        return dataUrl.split(',')[1];
    } catch (error) {
        console.warn('SVG foreignObject rasterization failed:', error);
        return null;
    }
}

    private blobToBase64(blob: Blob): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
                if (typeof reader.result === 'string') {
                    // Remove "data:image/png;base64," prefix to get raw base64
                    resolve(reader.result.split(',')[1]);
                } else {
                    resolve(''); 
                }
            };
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    // =========================================================================
    //  MARKDOWN SPECIFIC LOGIC
    // =========================================================================

    private async handleMarkdownImageSelection(view: MarkdownView): Promise<string | null> {
        const localImages = this.getImagesFromActiveFile(view.file, view.editor);

        if (localImages.length > 0) {
            return new Promise<string | null>((resolve) => {
                // Show modal to pick from local file images
                new LocalImagePickerModal(
                    this.app, 
                    localImages, 
                    // Success callback
                    async (file) => {
                        if (file) resolve(await this.fileToBase64(file));
                        else resolve(null);
                    },
                    // Fallback callback (Search Vault)
                    async () => {
                        resolve(await this.pickImageFromVault());
                    }
                ).open();
            });
        } else {
            // No local images? Go straight to vault search
            return await this.pickImageFromVault();
        }
    }

    // Used for "Ask about this note" context scanning
    async resolveImageFromText(editor: Editor): Promise<{ base64: string; cleanedText?: string } | null> {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || !view.file) return null;

        const images = this.getImagesFromActiveFile(view.file, editor);
        
        if (images.length > 0) {
            const base64 = await this.fileToBase64(images[0]);
            return base64 ? { base64 } : null;
        }
        
        return null;
    }

    private getImagesFromActiveFile(file: TFile | null, editor: Editor): TFile[] {
        if (!file) return [];

        const imageFiles: Set<TFile> = new Set();
        const seenPaths: Set<string> = new Set();

        const resolveAndAdd = (linkText: string) => {
            let cleanPath = linkText;
            
            // Clean Markdown syntax: image.png "Title" -> image.png
            if (cleanPath.includes('"')) cleanPath = cleanPath.split('"')[0];
            
            // Clean WikiLink alias: image.png|100 -> image.png
            if (cleanPath.includes('|')) cleanPath = cleanPath.split('|')[0];
            
            cleanPath = cleanPath.trim();

            if (!['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].some(ext => cleanPath.toLowerCase().endsWith('.' + ext))) {
                return;
            }

            const resolvedFile = this.app.metadataCache.getFirstLinkpathDest(cleanPath, file.path);
            if (resolvedFile instanceof TFile) {
                if (!seenPaths.has(resolvedFile.path)) {
                    imageFiles.add(resolvedFile);
                    seenPaths.add(resolvedFile.path);
                }
            }
        };

        // 1. Regex Scan (Current Editor Content)
        const wikiRegex = /!\[\[(.*?)\]\]/g;
        const mdRegex = /!\[.*?\]\((.*?)\)/g;
        const text = editor.getValue();
        let match;

        while ((match = wikiRegex.exec(text)) !== null) resolveAndAdd(match[1]);
        while ((match = mdRegex.exec(text)) !== null) resolveAndAdd(match[1]);

        // 2. Metadata Cache Scan (Reliable for full files)
        const cache = this.app.metadataCache.getFileCache(file);
        if (cache?.embeds) {
            for (const embed of cache.embeds) {
                resolveAndAdd(embed.link);
            }
        }

        return Array.from(imageFiles);
    }

    // =========================================================================
    //  PDF / SCREEN CAPTURE UI (RASTERIZER)
    // =========================================================================

    private capturePdfSelection(): Promise<string | null> {
        return new Promise((resolve) => {
            this.resolveCapture = resolve;
            this.startSelectionUI();
        });
    }

    private startSelectionUI() {
        if (this.isSelecting) this.cleanupSelection(); 
        this.isSelecting = true;

        this.selectionOverlay = document.body.createEl('div', { cls: 'ai-capture-overlay' });
        this.selectionOverlay.style.cssText = `
            position: fixed; top: 0; left: 0; right: 0; bottom: 0;
            z-index: 9999; cursor: crosshair; touch-action: none; 
            background-color: rgba(0, 0, 0, 0.1);
        `;

        this.selectionOverlay.addEventListener('pointerdown', this.onPointerDown.bind(this));
        this.selectionOverlay.addEventListener('pointermove', this.onPointerMove.bind(this));
        this.selectionOverlay.addEventListener('pointerup', this.onPointerUp.bind(this));
        // [FIX] Store the bound handler so we can actually remove it later
        this.boundOnKeyDown = this.onKeyDown.bind(this);
        document.addEventListener('keydown', this.boundOnKeyDown);
    }

    private onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') this.cancelCapture();
    }

    private onPointerDown(e: PointerEvent) {
        if (!this.selectionOverlay || !e.isPrimary) return;
        e.preventDefault();
        this.selectionOverlay.setPointerCapture(e.pointerId);

        this.isDragging = true;
        this.startX = e.clientX;
        this.startY = e.clientY;

        this.selectionDiv = this.selectionOverlay.createEl('div', { cls: 'ai-selection-box' });
        this.selectionDiv.style.cssText = `
            position: fixed; 
            border: 2px dashed var(--interactive-accent);
            background-color: rgba(var(--interactive-accent-rgb), 0.2);
            left: 0; top: 0; width: 0; height: 0; 
            pointer-events: none;
            transform: translate(${this.startX}px, ${this.startY}px);
        `;
    }

    private onPointerMove(e: PointerEvent) {
        if (!this.isDragging || !this.selectionDiv || !this.selectionOverlay) return;
        e.preventDefault();

        const currentX = e.clientX;
        const currentY = e.clientY;

        const left = Math.min(this.startX, currentX);
        const top = Math.min(this.startY, currentY);
        const width = Math.abs(this.startX - currentX);
        const height = Math.abs(this.startY - currentY);

        this.selectionDiv.style.transform = `translate(${left}px, ${top}px)`;
        this.selectionDiv.style.width = `${width}px`;
        this.selectionDiv.style.height = `${height}px`;
    }

    private async onPointerUp(e: PointerEvent) {
        if (!this.isDragging) return;
        e.preventDefault();
        this.selectionOverlay?.releasePointerCapture(e.pointerId);
        
        const rect = this.selectionDiv?.getBoundingClientRect();
        this.cleanupSelection();

        // Check for minimal size to avoid accidental clicks
        if (rect && rect.width > 5 && rect.height > 5) {
            new Notice('Capturing selection...');
            const base64 = await this.rasterizeRect(rect);
            if (this.resolveCapture) this.resolveCapture(base64);
        } else {
            if (this.resolveCapture) this.resolveCapture(null);
        }
        
        this.resolveCapture = null;
    }

    private cancelCapture() {
        this.cleanupSelection();
        if (this.resolveCapture) this.resolveCapture(null); 
        this.resolveCapture = null;
    }

    private cleanupSelection() {
        if (this.selectionOverlay) {
            this.selectionOverlay.remove();
        }
        this.selectionOverlay = null;
        this.selectionDiv = null;
        this.isSelecting = false;
        this.isDragging = false;
        // [FIX] Remove the stored bound handler, not the original method
        if (this.boundOnKeyDown) {
            document.removeEventListener('keydown', this.boundOnKeyDown);
            this.boundOnKeyDown = null;
        }
    }

    private async rasterizeRect(rect: DOMRect): Promise<string | null> {
        if (!this.activePdfLeaf || !this.activePdfLeaf.view) return null;
        
        const viewContainer = this.activePdfLeaf.view.containerEl;

        // Find visual elements intersecting the selection
        const targets = Array.from(viewContainer.querySelectorAll('canvas, img, svg'))
            .map(el => ({ el: el as HTMLElement, r: el.getBoundingClientRect() }))
            .filter(({ r }) => 
                rect.left < r.right && rect.right > r.left && 
                rect.top < r.bottom && rect.bottom > r.top
            );

        if (targets.length === 0) {
            new Notice("Selection empty.");
            return null;
        }

        const canvas = document.createElement('canvas');
        const scale = window.devicePixelRatio || 1; 
        
        canvas.width = rect.width * scale;
        canvas.height = rect.height * scale;
        
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        // Fill white (standard for documents)
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        let drewAnything = false;

        for (const { el, r } of targets) {
            // Source coordinates (relative to the element)
            const cssSx = Math.max(0, rect.left - r.left);
            const cssSy = Math.max(0, rect.top - r.top);
            
            // Width/Height to crop
            const cssW = Math.min(r.width - cssSx, rect.width - (r.left - rect.left));
            const cssH = Math.min(r.height - cssSy, rect.height - (r.top - rect.top));
            
            // Destination coordinates (relative to canvas)
            const destX = Math.max(0, (r.left - rect.left)) * scale;
            const destY = Math.max(0, (r.top - rect.top)) * scale;
            const destW = cssW * scale;
            const destH = cssH * scale;

            // Ratio calculation (Canvas internal size vs CSS size)
            let srcRatioX = 1, srcRatioY = 1;

            if (el instanceof HTMLCanvasElement) {
                srcRatioX = el.width / r.width;
                srcRatioY = el.height / r.height;
            } else if (el instanceof HTMLImageElement) {
                srcRatioX = el.naturalWidth / r.width;
                srcRatioY = el.naturalHeight / r.height;
            }

            try {
                ctx.drawImage(
                    el as CanvasImageSource, 
                    cssSx * srcRatioX, cssSy * srcRatioY, 
                    cssW * srcRatioX, cssH * srcRatioY, 
                    destX, destY, destW, destH
                );
                drewAnything = true;
            } catch(e) { 
                console.warn("Canvas Draw Error (Tainted?)", e);
            }
        }

        if (!drewAnything) return null;

        return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
    }

    private async fileToBase64(file: TFile): Promise<string | null> {
        try {
            const data = await this.app.vault.readBinary(file);
            return arrayBufferToBase64(data);
        } catch (e) {
            console.error(e);
            return null;
        }
    }

    async pickImageFromVault(): Promise<string | null> {
        const imageFiles = this.app.vault.getFiles().filter(file => 
            ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(file.extension.toLowerCase())
        );

        if (imageFiles.length === 0) {
            new Notice('No images found in vault.');
            return null;
        }

        const selectedFile = await new Promise<TFile | null>((resolve) => {
            new ImagePickerModal(this.app, imageFiles, resolve).open();
        });

        if (!selectedFile) return null;
        return await this.fileToBase64(selectedFile);
    }
}

// =========================================================================
//  MODALS
// =========================================================================

class LocalImagePickerModal extends Modal {
    files: TFile[];
    onChoose: (file: TFile | null) => void;
    onFallback: () => void;

    constructor(
        app: App, 
        files: TFile[], 
        onChoose: (file: TFile | null) => void,
        onFallback: () => void
    ) {
        super(app);
        this.files = files;
        this.onChoose = onChoose;
        this.onFallback = onFallback;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h3', { text: `Found ${this.files.length} Image(s) in Note` });
        contentEl.createDiv({ text: 'Select one or search the vault.', style: 'color: var(--text-muted); margin-bottom: 15px;' });

        const list = contentEl.createDiv();
        list.style.maxHeight = '300px';
        list.style.overflowY = 'auto';
        list.style.border = '1px solid var(--background-modifier-border)';
        list.style.borderRadius = '4px';
        list.style.marginBottom = '15px';

        this.files.forEach(f => {
            const item = list.createDiv({ cls: 'suggestion-item' });
            const iconSpan = item.createSpan({ cls: 'suggestion-icon' });
            setIcon(iconSpan, 'image-file');
            
            const textDiv = item.createDiv({ cls: 'suggestion-content' });
            textDiv.createDiv({ text: f.name, cls: 'suggestion-title' });
            textDiv.createDiv({ text: f.parent?.path || '/', cls: 'suggestion-note', style:'font-size:0.8em; color:var(--text-muted)'});
            
            item.onclick = () => {
                this.onChoose(f);
                this.close();
            }
        });

        const btnContainer = contentEl.createDiv();
        btnContainer.style.textAlign = 'right';
        new ButtonComponent(btnContainer)
            .setButtonText('Search Entire Vault')
            .onClick(() => {
                this.close();
                this.onFallback();
            });
    }

    onClose() { }
}

class ImagePickerModal extends Modal {
    files: TFile[];
    resolvePromise: (value: TFile | null) => void;

    constructor(app: App, files: TFile[], resolve: (value: TFile | null) => void) {
        super(app);
        this.files = files;
        this.resolvePromise = resolve;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h2', { text: 'Select an Image from Vault' });
        
        const inputContainer = contentEl.createDiv();
        inputContainer.style.marginBottom = '10px';
        
        const input = inputContainer.createEl('input', {type:'text', placeholder:'Type filename...'});
        input.style.width = '100%';
        
        const list = contentEl.createDiv();
        list.style.maxHeight = '300px';
        list.style.overflowY = 'auto';

        const render = (q='') => {
            list.empty();
            const lowerQ = q.toLowerCase();
            const matches = this.files.filter(f => f.name.toLowerCase().includes(lowerQ)).slice(0, 50);
            
            matches.forEach(f => {
                const item = list.createDiv({ cls: 'suggestion-item' });
                const iconSpan = item.createSpan({ cls: 'suggestion-icon' });
                setIcon(iconSpan, 'image-file');
                item.createSpan({ text: f.name });
                
                item.onclick = () => {
                    this.resolvePromise(f); 
                    this.close();
                }
            });
        }
        input.oninput = (e:any) => render(e.target.value);
        input.focus();
        render();
    }
    
    onClose() { this.resolvePromise(null); }
}