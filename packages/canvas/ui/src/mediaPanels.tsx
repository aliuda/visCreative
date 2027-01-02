import type { LocalOperation } from '@vis/protocol'
import type { OperationPanel } from './operations-ui'
import { FadePanel, FramePanel, GainPanel, NormalizePanel, SpeedPanel, SplitPanel, TrimPanel } from './MediaOperationPanels'

export const MEDIA_PANELS: Partial<Record<LocalOperation, OperationPanel>> = {
  'video.trim': TrimPanel,
  'video.frame': FramePanel,
  'audio.trim': TrimPanel,
  'audio.split': SplitPanel,
  'audio.speed': SpeedPanel,
  'audio.fade': FadePanel,
  'audio.gain': GainPanel,
  'audio.normalize': NormalizePanel,
}
