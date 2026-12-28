import {test} from 'node:test';
import assert from 'node:assert/strict';
import {merchantFeedXml,defaultFeedOffer} from '../src/lib/merchant-feed.ts';

const p = {id:'id1',name:'Caixa & papel',slug:'caixa',description:'<p>Caixa para bolo & doces</p>',price:10,stock_quantity:0,is_active:true,image_url:'/caixa.png',images:null,category:{name:'Embalagens'},product_images:[],product_variants:[]};
test('XML RSS canonical links and safe descriptions',()=>{
  const xml=merchantFeedXml([p]);
  assert.match(xml,/xmlns:g="http:\/\/base.google.com\/ns\/1.0"/);
  assert.match(xml,/<g:id>id1<\/g:id>/);
  assert.match(xml,/<g:title>Caixa &amp; papel<\/g:title>/);
  assert.match(xml,/<g:description>Caixa para bolo &amp; doces<\/g:description>/);
  assert.match(xml,/<g:link>https:\/\/www.saturnoembalagens.com.br\/product\/caixa<\/g:link>/);
  assert.match(xml,/<g:price>10.00 BRL<\/g:price>/);
  assert.match(xml,/<g:availability>out_of_stock<\/g:availability>/);
  assert.doesNotMatch(xml,/g:shipping|g:gtin|g:identifier_exists/);
});
test('SSR-equivalent default variant is selected by priority and availability',()=>{
  const product={...p,product_variants:[
    {id:'a',price:9,stock_quantity:0,is_active:true,sort_order:1},
    {id:'b',price:13.5,stock_quantity:4,is_active:true,sort_order:2},
    {id:'c',price:1,stock_quantity:4,is_active:false,sort_order:0},
    {id:'d',price:11,stock_quantity:4,is_active:true,sort_order:3}
  ]};
  assert.deepEqual(defaultFeedOffer(product),{price:13.5,stock:4});
  const xml=merchantFeedXml([product]);
  assert.match(xml,/<g:price>13.50 BRL<\/g:price>/);
  assert.match(xml,/<g:availability>in_stock<\/g:availability>/);
  assert.equal((xml.match(/<item>/g)||[]).length,1);
});
test('test, inactive, invalid price and missing image never published',()=>{
  const xml=merchantFeedXml([{...p,slug:'teste'},{...p,is_active:false},{...p,price:-1},{...p,image_url:null}]);
  assert.doesNotMatch(xml,/<item>/);
});
test('primary gallery image first and duplicate urls removed',()=>{
  const xml=merchantFeedXml([{...p,product_images:[
    {image_url:'/other.png',is_primary:false,sort_order:1},
    {image_url:'/primary.png',is_primary:true,sort_order:2},
    {image_url:'/other.png',is_primary:false,sort_order:3}]}]);
  assert.match(xml,/<g:image_link>https:\/\/www.saturnoembalagens.com.br\/primary.png<\/g:image_link>/);
  assert.equal((xml.match(/<g:additional_image_link>/g)||[]).length,1);
});
