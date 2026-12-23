// 必须是 cli.ts 的第一个 import（ESM 求值顺序 = import 声明顺序，DFS 最先求值）：
// react-reconciler/scheduler 的入口在模块求值时读 process.env.NODE_ENV 选 dev/prod build。
// dev build 的 profiling 在每次 commit 调 performance.measure("\u200b"+name, fiber)，
// measure 连同整棵 fiber 子树被 performance buffer（GC root）持住永不清空 →
// 高频渲染每帧泄漏 ~0.8MB → 长会话 OOM（2026-12-17 实证 9.6h/4GB）。
// CLI 工具不需要 React dev 工具，一律 production。
process.env.NODE_ENV ??= "production"
