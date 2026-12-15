import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
export async function executeWidget({choices=null,updateCode=null,updateStatus=200,scriptPath='/docs/AI-Usage-v07.js',extraFiles={},notifyError=false,stored={},settings={},remote=null,httpCode=200,networkError=false,parseError=false,moveError=false,family='medium',width=393,app=false,choice=-1,clipboard='',fields=[],storageError=false,source}={}){
 let sheetCount=0,moveFailed=false;
 const files=new Map(), keys=new Map([['AI_Usage_Readonly_GitHub_Token','TEST_ONLY_PHONE_TOKEN']]), roots=[],requests=[],allText=[],alerts=[],notifications=[];
 files.set('/docs/AIWidgetMonitor/usage.json',JSON.stringify(stored));
 files.set('/docs/AIWidgetMonitor/connection-v05.json',JSON.stringify(settings));
 files.set(scriptPath,'// current script');
 for(const [k,v] of Object.entries(extraFiles))files.set(k,typeof v==='string'?v:JSON.stringify(v));
 class Manager{
  documentsDirectory(){return '/docs';}joinPath(a,b){return a+'/'+b;}fileExists(p){return files.has(p);}createDirectory(){}
  readString(p){return files.get(p);}remove(p){files.delete(p);}move(a,b){if(moveError&&!moveFailed&&a.endsWith('usage.json.tmp')){moveFailed=true;throw Error('TEST_COMMIT_FAILURE');}if(!files.has(a)||files.has(b))throw Error('TEST_MOVE');files.set(b,files.get(a));files.delete(a);}writeString(p,s){if(storageError)throw Error('TEST_STORAGE');files.set(p,s);}
 }
 class View{
  constructor(type='stack',text){this.type=type;this.children=[];this.text=text;this.spacing=0;}
  addStack(){const v=new View();this.children.push(v);return v;}
  addText(t){const v=new View('text',String(t));this.children.push(v);allText.push(String(t));return v;}
  addImage(img){const v=new View('image');v.image=img;this.children.push(v);return v;}
  addSpacer(value){this.children.push({type:'spacer',value});}
  setPadding(...p){this.padding=p;}layoutHorizontally(){this.direction='horizontal';}layoutVertically(){this.direction='vertical';}centerAlignContent(){this.center=true;}rightAlignText(){this.right=true;}
 }
 class Draw{
  constructor(){this.shapes=[];}setFillColor(c){this.color=c.v;}addPath(p){this.path=p;}fillPath(){this.shapes.push({color:this.color,path:this.path});}getImage(){return {size:this.size,shapes:this.shapes};}
 }
 class Rect{constructor(x,y,width,height){Object.assign(this,{x,y,width,height});}}
 class Size{constructor(width,height){Object.assign(this,{width,height});}}
 class Path{addRoundedRect(rect,x,y){Object.assign(this,{rect,x,y});}}
 const mock={
  FileManager:{local:()=>new Manager(),iCloud:()=>new Manager()},module:{filename:scriptPath},Color:class{constructor(v){this.v=v;}},Font:{boldSystemFont:size=>({size,weight:'bold'}),semiboldSystemFont:size=>({size,weight:'semibold'}),systemFont:size=>({size,weight:'regular'})},Rect,Size,Path,DrawContext:Draw,
  ListWidget:class extends View{constructor(){super('widget');roots.push(this);}},SFSymbol:{named:()=>({applyFont(){},image:{symbol:true}})},Device:{screenSize:()=>({width})},
  Script:{setWidget:w=>{},complete(){},name:()=> 'AI-Usage-v07'},
  Keychain:{contains:k=>keys.has(k),get:k=>keys.get(k),set:(k,v)=>keys.set(k,v),remove:k=>keys.delete(k)},
  Data:{fromBase64String:s=>({toRawString:()=>Buffer.from(s,'base64').toString('utf8')})},Pasteboard:{pasteString:()=>clipboard},
  Request:class{constructor(url){this.url=url;requests.push(this);}async loadJSON(){if(networkError)throw Error('TEST_ONLY_NETWORK_SECRET');if(this.url.includes('/contents/widget/AI-Usage-v07.js')){this.response={statusCode:updateStatus};return updateCode===null?{message:'Not Found'}:{encoding:'base64',content:Buffer.from(updateCode).toString('base64')};}this.response={statusCode:httpCode};if(parseError)throw Error('MOCK_INVALID_JSON');return this.url.startsWith('https://api.github.com/')?{encoding:'base64',content:Buffer.from(JSON.stringify(remote)).toString('base64')}:remote;}},
  Alert:class{constructor(){if(!app)throw Error('ALERT_IN_WIDGET');this.fields=[];alerts.push(this);}addAction(){}addCancelAction(){}addTextField(_,v){this.fields.push(fields[this.fields.length]??v??'');}addSecureTextField(_,v){this.fields.push(fields[this.fields.length]??v??'');}textFieldValue(i){return this.fields[i];}async presentSheet(){if(choices)return choices[sheetCount++]??-1;return sheetCount++===0?choice:0;}async presentAlert(){return 0;}},
  Notification:class{async schedule(){if(notifyError)throw Error('denied');notifications.push({title:this.title,body:this.body,openURL:this.openURL});}},
  config:{runsInWidget:!app,widgetFamily:family},console:{warn(){},log(){}}
 };
 const code=source||fs.readFileSync(new URL('../widget/AI-Usage-v07.js',import.meta.url),'utf8');
 const result=await new AsyncFunction(...Object.keys(mock),code+'\nreturn {stored,settings};')(...Object.values(mock));
 return {...result,files,keys,roots,requests,allText,alerts,notifications};
}
