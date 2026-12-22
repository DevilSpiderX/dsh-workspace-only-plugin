/**
 * 命令语义表（T53）：把“这个词处在哪个参数位”变成可测试的纯函数。
 *
 * 这里只放**确定**的语义：已知文本命令、已知 PowerShell 模式运算符、
 * 已知字符串方法。扫描器仍保留保守回落——表里没有的命令/参数位照旧按
 * 路径候选处理（fail-closed），绝不因为“没收录”就静默放行。
 */

/** 直接输出文本、不访问文件的 PowerShell 命令（小写归一）。 */
export const PWSH_TEXT_COMMANDS: ReadonlySet<string> = new Set([
    "write-output", "write-host", "write-verbose", "write-warning", "write-information",
    "write-debug", "echo", "write"
]);

/** PowerShell 右侧是正则/模式文本的比较运算符（小写，不含前导 `-`）。 */
export const PWSH_PATTERN_OPERATORS: ReadonlySet<string> = new Set([
    "match", "notmatch", "imatch", "inotmatch", "cmatch", "cnotmatch",
    "like", "notlike", "ilike", "inotlike", "clike", "cnotlike",
    "replace", "ireplace", "creplace", "split", "isplit", "csplit",
    "join"
]);

/** 只对内存字符串操作的方法：参数是模式/替换文本，不是文件路径。 */
export const PWSH_STRING_METHODS: ReadonlySet<string> = new Set([
    "replace", "split", "startswith", "endswith", "contains", "indexof", "lastindexof",
    "substring", "trim", "trimstart", "trimend", "tolower", "tolowerinvariant",
    "toupper", "toupperinvariant", "insert", "remove", "padleft", "padright",
    "normalize", "equals", "compareto", "indexofany", "lastindexofany"
]);

/** PowerShell 参数名（不含前导 `-`）是否是 git 的消息文本参数。 */
export function isPwshMessageOption(commandName: string, param: string): boolean {
    if (commandName.toLowerCase() !== "git") return false;
    const name = param.toLowerCase();
    return name === "m" || name === "message";
}

/** 该命令的某个非参数词是否是直接展示文本（仅对简单字符串实参使用）。 */
export function isPwshTextCommand(commandName: string): boolean {
    return PWSH_TEXT_COMMANDS.has(commandName.toLowerCase());
}

/** `-notmatch` 等归一为去掉前导 `-` 的小写名字。 */
export function normalizePwshOperator(operator: string): string {
    return operator.replace(/^-/, "").toLowerCase();
}
