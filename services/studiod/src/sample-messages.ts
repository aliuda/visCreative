import type { Locale } from '@vis/protocol'

/** What the starter sample is made of, written once in the language it was opened in; from then on it is the author's to edit. */
export const sampleCopy: Record<Locale, {
  name: string; frame: string
  shot: string; character: string; umbrella: string
  promptTitle: string; prompt: string
  shotCategory: string; characterCategory: string; promptCategory: string
}> = {
  'zh-CN': {
    name: '示例：雨夜霓虹巷', frame: '第一场 · 雨夜抵达',
    shot: '镜 01 · 霓虹巷全景', character: '角色参考 · 林岚', umbrella: '道具 · 霓虹雨伞',
    promptTitle: '镜 02 · 提示词卡片',
    prompt: '雨夜霓虹巷近景特写，林岚身穿深蓝透明雨衣，回头看向镜头。湿润地面映出蓝橙两色霓虹，背景虚化，电影感打光。',
    shotCategory: '分镜', characterCategory: '角色', promptCategory: '提示词',
  },
  en: {
    name: 'Sample: Rainy Neon Alley', frame: 'Scene 01 · Arrival',
    shot: 'Shot 01 · Establishing', character: 'Character Ref · Kira', umbrella: 'Prop · Neon Umbrella',
    promptTitle: 'Shot 02 · Prompt card',
    prompt: 'Close-up in a rainy neon alley. Kira, in a translucent navy raincoat, looks back over her shoulder. Blue and amber neon reflect in the wet ground, shallow depth of field, cinematic light.',
    shotCategory: 'Shots', characterCategory: 'Characters', promptCategory: 'Prompts',
  },
}
