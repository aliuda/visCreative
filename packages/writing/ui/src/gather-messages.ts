import { defineMessages } from '@vis/ui-kit'

export const gatherMessages = defineMessages({
  title: '将系列汇集为作品', workName: '作品名称', note: '所选正文会复制到一部新作品中，各集保持不变，之后互不影响。再次汇集会另建一部新作品。',
  loading: '正在读取各集…', episodes: '各集正文', episode: (number: string) => `第 ${number} 集`, noEpisodes: '这个系列还没有任何一集',
  selected: (chapters: string, words: string) => `已选 ${chapters} 章，共 ${words} 字`, words: (words: string) => `${words} 字`,
  include: (title: string) => `包含：${title}`, chapterTitle: (episode: string) => `章节标题：${episode}`, chapterTitleOf: (episode: string, index: string) => `章节标题：${episode}，第 ${index} 篇`,
  copyOf: (work: string) => `“${work}”的副本`, copyOfUnknown: '某部作品的副本', noText: '无正文', unavailable: '无法读取',
  reload: '重新载入预览', cancel: '取消', create: '创建作品', creating: '正在创建…',
}, {
  title: 'Gather series into a work', workName: 'Work name', note: 'The selected texts are copied into a new work. The episodes stay as they are, and later edits do not carry over. Gathering again creates another new work.',
  loading: 'Reading the episodes…', episodes: 'Episode texts', episode: (number: string) => `Episode ${number}`, noEpisodes: 'This series has no episodes yet',
  selected: (chapters: string, words: string) => `${chapters} ${chapters === '1' ? 'chapter' : 'chapters'}, ${words} ${words === '1' ? 'word' : 'words'}`, words: (words: string) => `${words} ${words === '1' ? 'word' : 'words'}`,
  include: (title: string) => `Include: ${title}`, chapterTitle: (episode: string) => `Chapter title: ${episode}`, chapterTitleOf: (episode: string, index: string) => `Chapter title: ${episode}, text ${index}`,
  copyOf: (work: string) => `Copy of ${work}`, copyOfUnknown: 'Copy of a work', noText: 'No text', unavailable: 'Could not be read',
  reload: 'Reload preview', cancel: 'Cancel', create: 'Create work', creating: 'Creating…',
})
