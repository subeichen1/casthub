// 可直接展示给控制台的业务错误（区别于内部异常）。
//
// 单独成文件是为了让 planner / coordinator 等模块在抛错时无需反向依赖 console-ws，
// 保持依赖方向严格单向：console-errors ← track-planner ← console-ws。
export class ConsoleActionError extends Error {}
