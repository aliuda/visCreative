export const installHint = {
  zh: '请安装 agy 或设置 VIS_AGY_PATH',
  en: 'Install agy or set VIS_AGY_PATH',
}

export const usageHint = {
  summary: {
    zh: '使用当前 Antigravity 认证可用的模型。',
    en: 'Uses the models your Antigravity auth offers.',
  },
  setup: {
    zh: '如果你已在终端中登录 `agy`，可以直接使用当前登录状态。也可以设置 `GEMINI_API_KEY` 后重启 visCreative；我们更推荐这种方式，可以避免个人 Google 账号的服务条款风险。使用 Google Cloud 按量付费或 Gemini Enterprise 时，请配置应用默认凭据（ADC），设置 `AGY_ADC_AUTH=true`，并取消设置 `GEMINI_API_KEY`。在 macOS 上复用终端登录时，visCreative 必须直接启动 Google 官方签名的 agy 程序：如果 `agy` 是包装脚本，请将 `VIS_AGY_PATH` 指向真正的程序，并为 studiod 设置所需的 `HTTP_PROXY` / `HTTPS_PROXY`。',
    en: 'If you’ve signed in to `agy` in a terminal, you can use that sign-in here. You can also set `GEMINI_API_KEY` and restart visCreative; we recommend this to avoid terms-of-service risk for your personal Google account. For Google Cloud pay-as-you-go or Gemini Enterprise, configure Application Default Credentials (ADC), set `AGY_ADC_AUTH=true`, and unset `GEMINI_API_KEY`. On macOS, reusing the terminal sign-in needs visCreative to start the official Google-signed agy binary directly: if `agy` is a wrapper script, set `VIS_AGY_PATH` to the real binary and give studiod any proxy through `HTTP_PROXY` / `HTTPS_PROXY`.',
  },
}
