// 用户自己的工作台脚本。取消注释即可试用 Alt + Shift + N 快捷键。
// bridge 提供导航、服务和插件贡献接口，shadow 是工作台的 ShadowRoot。
// signal 在卸载时自动中止。也可以返回清理函数注销资源。
export function mount({ bridge, shadow, signal }) {
  // window.addEventListener('keydown', event => {
  //   if (event.isComposing || event.repeat || !event.altKey || !event.shiftKey || event.code !== 'KeyN') return;
  //   event.preventDefault();
  //   shadow.querySelector('button[data-act="new"]')?.click();
  // }, { signal });
}
