// 开通云开发后，请将占位符替换为本小程序的云环境 ID。
// 示例：ENV_ID: 'prod-8g2h4k5l'
// 小程序运行时没有 Node.js 的 process.env，前端直接使用云环境 ID。
module.exports = {
  ENV_ID: 'your-env-id',
  MAX_FILE_SIZE: 10 * 1024 * 1024,
  ALLOW_EXT: ['doc', 'docx'],
  KEEP_DAYS: 7,
  SLOW_CONVERSION_MS: 15000,
  CONVERSION_POLL_INTERVAL_MS: 2500,
  CONVERSION_POLL_TIMEOUT_MS: 90000,
  // 云端在此时间内仍查不到任务记录，视为提交没有到达云函数，提示用户重新转换。
  CONVERSION_MISSING_GRACE_MS: 20000,
  HISTORY_PAGE_SIZE: 20,
  // 文件名最大展示长度（字符数）
  MAX_FILENAME_LENGTH: 190,
  // 本地缓存最大数量
  MAX_CACHE_SIZE: 50,
  PREFER_ENGINE: '',
  MAX_EDIT_PARAGRAPHS: 200,
  MAX_EDIT_TEXT: 5000
};
