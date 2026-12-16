import fs from 'node:fs';
import { mergeDeckOrder } from '../src/store.js';
const cases = [
  {name:'基本重排',cur:['A','B','C','D'],req:['C','A','B','D'],want:['C','A','B','D']},
  {name:'缺失项按原顺序追加到末尾',cur:['A','B','C','D'],req:['C','A'],want:['C','A','B','D']},
  {name:'外来 id 被忽略',cur:['A','B','C'],req:['B','X','A','C'],want:['B','A','C']},
  {name:'重复 id 只认第一次',cur:['A','B','C'],req:['C','C','A'],want:['C','A','B']},
  {name:'空请求保持原顺序',cur:['A','B','C'],req:[],want:['A','B','C']},
  {name:'空列表安全',cur:[],req:['A'],want:[]},
];
let fail=0; for(const c of cases){const got=mergeDeckOrder(c.cur,c.req);const ok=JSON.stringify(got)===JSON.stringify(c.want);console.log(`${ok?'✅':'❌'} ${c.name} → ${got.join(',')}`);if(!ok)fail++;}
// 把真实课程序列做 500 次随机排列：永远不增不减不重复
const base=['A','B','C','D','E','F'];
let seed=42; const rnd=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/2**32;};
for(let t=0;t<500;t++){let req=[...base];for(let i=req.length-1;i>0;i--){let j=Math.floor(rnd()*(i+1));[req[i],req[j]]=[req[j],req[i]];}req=req.slice(0,Math.floor(rnd()*req.length));const got=mergeDeckOrder(base,req);if(got.length!==base.length||new Set(got).size!==base.length||base.some(id=>!got.includes(id))){console.log('❌ 随机排列丢项',got);fail++;break;}}
console.log(fail?`失败 ${fail}`:'通过全部合并规则 + 500 次随机排列不丢项');process.exit(fail?1:0);
