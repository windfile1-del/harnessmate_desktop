import { inflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
export const color=n=>((0x102030+n*0x173d59)%0xffffff).toString(16).padStart(6,'0');
// Actual PNG decode of the visible status patch, rather than reading the test
// state file to pretend the model saw a screen/server-side mutation.
export function readPixel(block,x=378,y=49){
 const b=Buffer.from(block?.data||'','base64');assert.equal(b.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
 let p=8,width,height,channels,depth,idat=[];while(p+12<=b.length){const len=b.readUInt32BE(p),type=b.toString('ascii',p+4,p+8),q=b.subarray(p+8,p+8+len);if(type==='IHDR'){width=q.readUInt32BE(0);height=q.readUInt32BE(4);depth=q[8];channels=q[9]===2?3:q[9]===6?4:0;}if(type==='IDAT')idat.push(q);p+=len+12;if(type==='IEND')break;}
 assert(depth===8&&channels&&x<width&&y<height);const raw=inflateSync(Buffer.concat(idat));const rowBytes=width*channels;let previous=Buffer.alloc(rowBytes),row=Buffer.alloc(rowBytes);
 const paeth=(a,b,c)=>{const q=a+b-c,pa=Math.abs(q-a),pb=Math.abs(q-b),pc=Math.abs(q-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c;};
 for(let r=0;r<=y;r++){const off=r*(rowBytes+1),filter=raw[off];assert(filter<=4);for(let i=0;i<rowBytes;i++){const a=i>=channels?row[i-channels]:0,b=previous[i],c=i>=channels?previous[i-channels]:0;row[i]=(raw[off+i+1]+(filter===1?a:filter===2?b:filter===3?Math.floor((a+b)/2):filter===4?paeth(a,b,c):0))&255;}[row,previous]=[previous,row];}
 return previous.subarray(x*channels,x*channels+3).toString('hex');
}
