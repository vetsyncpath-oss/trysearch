const {test}=require('node:test');
const assert=require('node:assert/strict');
const {load}=require('./runtime.cjs');
const {ParentCombinationTracker}=load('library/ParentCombination');

const c=(source,cls,terms=[source])=>({source,class:cls,terms,synonyms:[],weight:1,isMain:false});
const parents=[c('опухоль','nosology',['опухоль','tumor']),c('карцинома','nosology',['карцинома','carcinoma']),c('надпочечник','anatomy',['надпочечник','adrenal gland'])];
const check=(items,...texts)=>{const t=new ParentCombinationTracker(items);for(const text of texts)t.addText(text);return t.evaluate();};

test('two different parents or a single anatomical parent admit a route',()=>{
 assert.equal(check(parents,'Опухоли надпочечника').reason,'combination');
 assert.equal(check(parents,'Надпочечник').reason,'anatomy');
 assert.equal(check(parents,'Опухоль').eligible,false);
 assert.equal(check(parents,'Карцинома').eligible,false);
 assert.equal(check(parents,'tumor of the adrenal gland').reason,'combination');
});
test('one multiword parent and one sole parent admit routes',()=>{
 const both=[c('дыхательная недостаточность','nosology'),c('опухоль','nosology')];
 assert.equal(check(both,'Дыхательной недостаточности').reason,'multiword');
 assert.equal(check([c('травма','generic')],'Травма').reason,'only-parent');
 assert.equal(check([c('травма','generic')],'Перелом').eligible,false);
});
test('one shared alias occurrence cannot impersonate two different parents',()=>{
 const both=[c('опухоль','nosology',['cancer']),c('карцинома','nosology',['cancer'])];
 assert.equal(check(both,'Cancer').eligible,false);
 assert.equal(check(both,'Cancer и cancer').eligible,false);
 assert.equal(check(both,'Cancer','Cancer').eligible,false);
});
test('parent aliases are alternatives and must have their real boundaries',()=>{
 const both=[c('опухоль','nosology',['tumor','tumour']),c('карцинома','nosology',['carcinoma'])];
 assert.equal(check(both,'tumor tumour').eligible,false);
 assert.equal(check(both,'tumorous tissue with carcinoma').eligible,false);
 assert.equal(check(both,'tumor and carcinoma').reason,'combination');
});
test('parents may be distributed between heading and checked chapter pages',()=>{
 assert.equal(check(parents,'Опухоль','Карцинома').reason,'combination');
 const t=new ParentCombinationTracker(parents);t.addText('Опухоль');assert.equal(t.evaluate().eligible,false);
 t.addText('Карцинома');assert.equal(t.evaluate().reason,'combination');
});
test('a multiword alias cannot be assembled across separate pages',()=>{
 const both=[c('диагноз','nosology',['adrenal carcinoma']),c('опухоль','nosology')];
 assert.equal(check(both,'adrenal','carcinoma').eligible,false);
});
