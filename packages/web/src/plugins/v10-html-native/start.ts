import { mount } from './mount';
const container=document.getElementById('v10-entry');
if(!container)throw new Error('Blue V10 renderer root unavailable');
const dispose=mount({container});
window.addEventListener('pagehide',dispose,{once:true});
