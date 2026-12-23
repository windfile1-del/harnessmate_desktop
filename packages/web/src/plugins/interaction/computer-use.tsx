import { Monitor } from 'lucide-react';
import { makePanel, type PanelProps } from './panel';

function Windows({armed,caption}:PanelProps){
  return <div className="empty">
    <Monitor size={38}/>
    <strong>{armed?'已连接所选窗口':'仅操作你选择的窗口'}</strong>
    <span role="status">{armed?caption:'窗口内容会发送给当前模型'}</span>
    <kbd>F8 停止</kbd>
  </div>;
}
export const mount=makePanel('windows',Windows);
