// Test processes only. Some restricted containers forbid even local NIC enumeration.
const os=require('node:os')
try{os.networkInterfaces()}catch(e){
  if(e.syscall!=='uv_interface_addresses')throw e
  os.networkInterfaces=()=>({})
}
