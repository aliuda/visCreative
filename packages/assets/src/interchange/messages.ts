import type { ReportCode, ReportSeverity } from './ir'

// RFC 0058 1.4: copy of translation-report.md. The JSON report is the source; this only renders it for the author.

export type ReportLocale = 'zh' | 'en'

type ReportMessages = {
  title: (name: string) => string
  intro: string
  summary: string
  severity: Record<ReportSeverity, string>
  rate: string
  /** Separator between a summary label and its value */
  colon: string
  /** A frame rate: whole rates as `30 fps`, fractional ones with the exact ratio */
  fps: (value: string, exact: string) => string
  duration: string
  frames: (count: number) => string
  notCarried: string
  nothingLost: string
  item: string
  count: string
  where: string
  cutList: string
  cutIndex: string
  cutFrame: string
  cutTimecode: string
  cutKind: string
  kind: { cut: string; transition: string }
  noCuts: string
  codes: Record<ReportCode, string>
}

export const reportMessages: Record<ReportLocale, ReportMessages> = {
  en: {
    title: name => `Translation report: ${name}`,
    intro: 'What carried over into the editable timeline, what changed on the way, and the cut list to check against the reference render.',
    summary: 'Summary',
    severity: { lost: 'Not carried over', approximated: 'Approximated', warning: 'Warnings', info: 'Notes' },
    rate: 'Frame rate',
    colon: ': ',
    fps: (value, exact) => exact ? `${value} fps (${exact})` : `${value} fps`,
    duration: 'Duration',
    frames: count => `${count} ${count === 1 ? 'frame' : 'frames'}`,
    notCarried: 'Details',
    nothingLost: 'Everything was carried over.',
    item: 'Item',
    count: 'Count',
    where: 'Where',
    cutList: 'Cut list',
    cutIndex: '#',
    cutFrame: 'Frame',
    cutTimecode: 'Timecode',
    cutKind: 'Kind',
    kind: { cut: 'Cut', transition: 'Transition' },
    noCuts: 'The main track has no edits.',
    codes: {
      color: 'Color correction', crop: 'Crop', crop_keys: 'Animated crop', transform: 'Position and scale', overlay_placement: 'Overlay placement',
      overlay_placement_keys: 'Animated overlay placement', opacity: 'Opacity', ducking: 'Auto-ducking', loudness_target: 'Loudness target',
      clip_volume: 'Clip volume', track_volume: 'Track volume', audio_fade: 'Audio fades', text_style: 'Text styling', text_position: 'Text position',
      transition_kind: 'Transition written as a dissolve', tail_hold: 'Held last frame at the end', frame_clamp: 'Clip shorter than one frame',
      marker_endpoint: 'Marker moved onto the last frame', marker_color: 'Marker color mapped to the nearest color', link_absent: 'Picture and sound are not linked',
      title_placeholder: 'Text written as title placeholders', source_short: 'Source ends before the clip does', handle_tail_clone: 'Transition needs frames past the source end',
      frame_count_estimated: 'Source frame count estimated', timecode_negative: 'Negative source timecode', timecode_malformed: 'Unreadable source timecode',
      timecode_drop_frame_mismatch: 'Drop-frame timecode at a non-NTSC rate', rate_nonstandard: 'Nonstandard frame rate; set an explicit output rate',
      rate_unsupported_target: 'Frame rate not supported by the target editing software', mixed_rate: 'Source at a different frame rate', library_reference: 'Media stays in the visCreative library',
      extension_guessed: 'File type guessed', drift_exceeds_half_frame: 'Cut moved by more than half a frame',
      timecode_missing: 'Sources without timecode start at 00:00:00:00', timecode_conflict: 'Conflicting timecode tags', audio_retime_pitch: 'Retimed sound may change pitch', audio_crossfade_curve: 'Audio crossfade curve differs (linear in the render)',
      muted_or_hidden: 'Muted or hidden track written disabled',
    },
  },
  zh: {
    title: name => `转换报告：${name}`,
    intro: '哪些内容已转换为可编辑时间线、哪些在转换中有所近似，以及用来与参考视频核对的剪切点列表。',
    summary: '概览',
    severity: { lost: '未能转换', approximated: '近似转换', warning: '提醒', info: '说明' },
    rate: '帧率',
    colon: '：',
    fps: (value, exact) => exact ? `${value} fps（${exact}）` : `${value} fps`,
    duration: '时长',
    frames: count => `${count} 帧`,
    notCarried: '明细',
    nothingLost: '所有内容都已转换。',
    item: '项目',
    count: '数量',
    where: '位置',
    cutList: '剪切点列表',
    cutIndex: '#',
    cutFrame: '帧',
    cutTimecode: '时间码',
    cutKind: '类型',
    kind: { cut: '硬切', transition: '转场' },
    noCuts: '主轨没有剪切点。',
    codes: {
      color: '调色', crop: '裁剪', crop_keys: '裁剪动画', transform: '位置与缩放', overlay_placement: '叠加层位置',
      overlay_placement_keys: '叠加层位置动画', opacity: '不透明度', ducking: '自动闪避', loudness_target: '响度目标',
      clip_volume: '片段音量', track_volume: '轨道音量', audio_fade: '声音淡入淡出', text_style: '文字样式', text_position: '文字位置',
      transition_kind: '转场已转为叠化', tail_hold: '结尾定格最后一帧', frame_clamp: '片段不足一帧',
      marker_endpoint: '标记移到最后一帧', marker_color: '标记颜色映射为最接近的颜色', link_absent: '画面与声音未链接',
      title_placeholder: '文字已导出为占位标题', source_short: '素材长度短于片段时长', handle_tail_clone: '转场需要素材结尾之后的画面',
      frame_count_estimated: '素材帧数为估算值', timecode_negative: '素材时间码为负', timecode_malformed: '素材时间码无法识别',
      timecode_drop_frame_mismatch: '非 NTSC 帧率使用了丢帧时间码', rate_nonstandard: '非标准帧率，建议设置明确的输出帧率',
      rate_unsupported_target: '目标剪辑软件不支持此帧率', mixed_rate: '素材帧率与序列不同', library_reference: '素材仍在 visCreative 素材库中',
      extension_guessed: '文件类型为推测', drift_exceeds_half_frame: '剪切点偏移超过半帧',
      timecode_missing: '无时间码的素材从 00:00:00:00 开始', timecode_conflict: '时间码标签不一致', audio_retime_pitch: '变速声音可能改变音高', audio_crossfade_curve: '声音交叉淡化曲线不同（渲染中为线性）',
      muted_or_hidden: '静音或隐藏轨道已导出为停用状态',
    },
  },
}
