import { defineMessages } from '@vis/ui-kit'

export const sceneHostMessages = defineMessages({
  saveBeforeAccept: '请先解决场景保存冲突，再接受建议。',
  scene: '3D 场景',
  loading: '正在打开场景…',
  close: '关闭场景',
  model: (number: string) => `模型 ${number}`,
  panelMissing: '画格已删除',
  imageOnly: '场景画面必须是图片',
  uploadsOff: '现在不能在这里添加新图片或模型',
  modelOnly: '请选择 GLB 模型文件',
}, {
  saveBeforeAccept: 'Resolve the scene save conflict before accepting a proposal.',
  scene: '3D scene',
  loading: 'Opening scene…',
  close: 'Close scene',
  model: (number: string) => `Model ${number}`,
  panelMissing: 'The panel has been deleted',
  imageOnly: 'Scene frames require an image',
  uploadsOff: 'New images and models cannot be added here right now',
  modelOnly: 'Choose a GLB model file',
})
