// 构建戳：esbuild define 注入（build.mjs，随 dist 固化）——banner 显示，肉眼自查会话进程版本。
// 自举坑防线：宿主进程吃的是启动时代的 dist，修复后必须核对每个会话 banner 的戳才能断言"新代码在跑"。
// tsx dev 无 define，typeof guard 退化，别让 dev 模式炸 ReferenceError。
declare const __BUILD_STAMP__: string | undefined
export const BUILD_STAMP: string = typeof __BUILD_STAMP__ === "undefined" ? "(dev)" : __BUILD_STAMP__
