/**
 * 扫描器验证（任务 A）。用合成路径——POSIX 与 Windows 写法都有——对
 * `src/host/scanner.ts` 的纯词法门禁做直测，含误报对照组。不需要部署或
 * DSH 运行时：
 *
 *   node scripts/verify-scanner.ts
 */
import {homedir} from "node:os";
import {join} from "node:path";
import {
    builtinAlwaysDirs,
    builtinAttachmentDir,
    builtinReadOnlyAllows,
    denyMatch,
    directoryOf,
    expandHomeSpelling,
    genericTargets,
    isPlatformTempTarget,
    isRegexOrCommentSlash,
    lexicallyWithin,
    officeKitSessionOutputDir,
    PATH_RULE,
    pathReason,
    sameLocation,
    scanTargets,
    sensitiveMatch,
    shellEntries,
    shellReason,
    toolAccessKind
} from "../src/host/scanner.ts";
import type {SensitiveConfig} from "../src/host/scanner.ts";
import {classifyShape, initSyntaxParsers, isRegexShapedText, parseShellWords} from "../src/host/shell-syntax.ts";
import type {ShellDialect} from "../src/host/shell-syntax.ts";

await initSyntaxParsers();

const posixRoot = "/Volumes/CBR DATA/项目/dsh-workspace-only-plugin";
const winRoot = "C:\\work\\project";

/**
 * [command, expected, root?] —— expected 为 "FLAG"（门禁触发）或 "OK"（放行）。
 * Windows 用例只使用合成路径。
 */
const cases: [string, string, string, ShellDialect?][] = [
    // --- 既有 POSIX 回归 ---
    ["cat /etc/passwd", "FLAG", posixRoot],
    ["node -e \"console.log(require('fs').readFileSync('/etc/passwd','utf8'))\"", "FLAG", posixRoot],
    ["python3 -c \"print(open('/etc/passwd').read())\"", "FLAG", posixRoot],
    ["node -e \"console.log(require('fs').existsSync('/etc/hosts'))\"", "FLAG", posixRoot],
    ["cd \"/Volumes/CBR DATA/项目/dsh-workspace-only-plugin\" && ls", "OK", posixRoot],
    ["mkdir -p src/x && echo ok", "OK", posixRoot],
    // --- Windows：盘符 token ---
    ["type C:\\tmp\\example.txt", "FLAG", winRoot],
    ["type c:\\tmp\\example.txt", "FLAG", winRoot],
    ["type C:/tmp/example.txt", "FLAG", winRoot],
    ["cd C:\\work\\project && dir", "OK", winRoot],
    ["cd c:\\work\\PROJECT\\src && dir", "OK", winRoot],
    // --- Windows：解释器字符串内嵌的盘符路径 ---
    ["node -e \"console.log(require('fs').existsSync('C:\\tmp\\example'))\"", "FLAG", winRoot],
    ["python -c \"print(open('C:\\\\tmp\\\\example').read())\"", "FLAG", winRoot],
    ["node -e \"console.log(require('fs').existsSync('C:\\work\\project\\src'))\"", "OK", winRoot],
    // --- Windows：`..\` / `../` / 混合分隔符逃逸 ---
    ["type ..\\secrets.txt", "FLAG", winRoot],
    ["type ..\\..\\secrets.txt", "FLAG", winRoot],
    ["type ../secrets.txt", "FLAG", winRoot],
    ["type a\\..\\..\\secrets.txt", "FLAG", winRoot],
    ["type ..", "FLAG", winRoot],
    ["move src\\a.txt dist\\b.txt", "OK", winRoot],
    // --- Windows：UNC ---
    ["type \\\\server\\share\\x", "FLAG", winRoot],
    ["type \"\\\\server\\share\\x\"", "FLAG", winRoot],
    // --- Windows：重定向前缀 ---
    ["echo hi > C:\\tmp\\example.txt", "FLAG", winRoot],
    ["echo hi 2> C:\\tmp\\example.txt", "FLAG", winRoot],
    ["echo hi &>> C:\\tmp\\example.txt", "FLAG", winRoot],
    ["echo hi > out.log", "OK", winRoot],
    // --- Windows：引号 ---
    ["type \"C:\\tmp\\example.txt\"", "FLAG", winRoot],
    ["type 'C:\\tmp\\example.txt'", "FLAG", winRoot],
    ["type \"src\\x\"", "OK", winRoot],
    // --- 误报对照组：普通单词与相对路径段永不触发 ---
    ["type src\\x", "OK", winRoot],
    ["type src/x", "OK", winRoot],
    ["echo hello world", "OK", winRoot],
    ["findstr main src\\index.js", "OK", winRoot],
    ["git status", "OK", winRoot],
    ["node -e \"console.log('abc/x')\"", "OK", winRoot],
    // T3：home 写法按 token 展开；单引号包住的词是字面量。
    ["echo '$HOME'", "OK", winRoot],
    ["cat $HOME/secret", "FLAG", winRoot],
    ["type $env:USERPROFILE\\x", "FLAG", winRoot],
    // T7：赋值/选项值的 `=` 形式此前被完全漏掉。
    ["FOO=/etc/secret node app.js", "FLAG", winRoot],
    ["tool --out=C:\\x", "FLAG", winRoot],
    ["tool --out=/etc/x", "FLAG", winRoot],
    // T7 误报防护：普通值与 URL 形态保持静默。
    ["awk '{print $1}'", "OK", winRoot],
    ["echo a=b", "OK", winRoot],
    ["curl -d a=b https://x/y", "OK", winRoot],
    // --- home 与 $HOME 仍会触发 ---
    ["type %USERPROFILE%\\x", "FLAG", winRoot],
    ["type ~\\x", "FLAG", winRoot],
    ["type ~", "FLAG", winRoot],
    ["echo $HOME", "FLAG", winRoot],
    // --- T15：正则/注释斜杠串是模式文本，不是路径 ---
    ["Write-Output \"--- src/host/scanner.js head 45 ---\"; (Get-Content src/host/scanner.js -TotalCount 45) -join \"`n\"; Write-Output \"\"; Write-Output \"--- comment counts ---\"; Write-Output \"src comment lines: $((Select-String -Path src/host/scanner.js -Pattern '^\\s*(//|/\\*|\\*)').Count)\"; Write-Output \"lib comment lines: $((Select-String -Path lib/scanner.js -Pattern '^\\s*(//|/\\*|\\*)').Count)\"; Write-Output \"--- lib/index.js comment lines: $((Select-String -Path lib/index.js -Pattern '^\\s*(//|/\\*|\\*)').Count) vs src: $((Select-String -Path src/host/index.js -Pattern '^\\s*(//|/\\*|\\*)').Count)\"", "OK", winRoot, "pwsh"],
    ["Write-Output \"src comment lines: $((Select-String -Path src/host/scanner.js -Pattern '^\\s*(//|/\\*|\\*)').Count)\"", "OK", winRoot, "pwsh"],
    ["awk '// {print $1}'", "OK", winRoot],
    ["grep // src", "OK", winRoot],
    ["echo '/* comment */'", "OK", winRoot],
    ["node -e \"console.log('//x')\"", "OK", winRoot],
    ["findstr \"^//\" src\\index.js", "OK", winRoot],
    ["sed 's|//|/|g' x.txt", "OK", winRoot],
    // T15 漏报对照组：UNC 斜杠写法与根 glob 仍会触发。
    ["cat //server/share/x", "FLAG", winRoot],
    ["tool --out=//server/share/x", "FLAG", winRoot],
    ["echo /*", "FLAG", winRoot],
    ["grep // /etc/x", "FLAG", winRoot],
    // --- 语法层改善组：正则字面量/模式位不是文件访问面（误报 → OK）---
    ["awk '/^\\// {print}'", "OK", winRoot],
    ["rg '/^\\d+$/'", "OK", winRoot],
    ["grep -E '/^\\/x/' src", "OK", winRoot],
    ["node -e \"s.replace(/^\\s+/, '')\"", "OK", winRoot],
    ["Select-String -Path src -Pattern '/^\\//' ", "OK", winRoot, "pwsh"],
    ["awk '/^\\/etc\\/passwd$/'", "OK", winRoot],
    ["awk '/foo/'", "OK", winRoot],
    ["grep -E '/^\\/x\\/y/' src", "OK", winRoot],
    // --- 语法层回归组：绝不放宽硬路径/逃逸/真实目录/内嵌真实路径 ---
    ["cat /foo/", "FLAG", winRoot],
    ["cat /usr/bin/", "FLAG", winRoot],
    // T53：模式参数位本身不是文件路径（`/etc/passwd` 作为 awk 模式不再 FLAG）；
    // 同一条命令里真正的文件参数仍由 `/etc/y` 用例看守。
    ["awk '/etc/passwd'", "OK", winRoot],
    ["bash -c \"cat /etc/x\"", "FLAG", winRoot],
    ["node -e \"cat('/etc/x')\"", "FLAG", winRoot],
    ["awk '/x/ /etc/y'", "FLAG", winRoot],
    ["awk '/^//' /etc/y", "FLAG", winRoot],
    ["grep '//x' /etc/z", "FLAG", winRoot],
    ["echo $((1+2))", "OK", winRoot],
    // --- T41 改善组：Git for Windows 的 bash 把 `C:\work\project` 呈现为
    // `/c/work/project`；白名单里存盘符写法必须照样命中（此前每次都弹卡片）---
    ["cat /c/work/project/src/a.txt", "OK", winRoot],
    ["cd /c/work/project/src && ls", "OK", winRoot],
    ["cat /cygdrive/c/work/project/src/a.txt", "OK", winRoot],
    ["cat /c/work/PROJECT/src/a.txt", "OK", winRoot],
    // --- T41 回归组：跨盘符、其他盘根、逃逸仍是外部 ---
    ["cat /c/tmp/example.txt", "FLAG", winRoot],
    ["cat /d/work/project/src/a.txt", "FLAG", winRoot],
    ["cat /c/work/project/../../secrets.txt", "FLAG", winRoot],
    ["cat /etc/passwd", "FLAG", winRoot],
    // --- T46 改善组：`cmd /c` 之类的 Windows 斜杠开关不是路径（生产机实测主因）---
    ["cmd /c \"mvnw.cmd -o -pl business-platform-service/business-platform-fire -am -Dtest=FooTest test\"", "OK", winRoot, "pwsh"],
    ["cmd.exe /k dir", "OK", winRoot, "pwsh"],
    ["cmd /e:on /v:on /c dir", "OK", winRoot, "pwsh"],
    ["cmd /c \"mvnw.cmd -o test\"", "OK", winRoot, "bash"],
    ["findstr /R foo src\\x.txt", "OK", winRoot],
    ["reg /e:on query HKCU\\Software", "OK", winRoot, "pwsh"],
    // --- T46 回归组：开关豁免不得放宽真实路径 ---
    // 引号内的越界路径照样拦（开关本身被豁免，内嵌路径仍由 INTERIOR 扫描判定）。
    ["cmd /c \"type C:\\tmp\\x\"", "FLAG", winRoot, "pwsh"],
    // 非白名单命令的 `/c`、`/etc` 仍是真实 POSIX 路径。
    ["cat /c", "FLAG", winRoot],
    ["cat /etc", "FLAG", winRoot],
    ["cd /c/Users/Devil", "FLAG", winRoot],
    // 多段写法（MSYS 盘符写法）不是开关形态。
    ["cmd /c/Users/Devil", "FLAG", winRoot, "pwsh"],
    ["type \\\\server\\share\\x", "FLAG", winRoot],
    ["Compare-Object a b", "OK", winRoot, "pwsh"],
    // --- T53：命令语义/参数位与内嵌代码（生产误判回归组）---
    ["Join-Path $tmp ($name -replace '/','_')", "OK", winRoot, "pwsh"],
    ["Get-ChildItem | ForEach-Object { ($_ -split '/')[0..2] -join '/' }", "OK", winRoot, "pwsh"],
    ["Where-Object { $_.FullName -notmatch '\\\\src\\\\test\\\\' }", "OK", winRoot, "pwsh"],
    ["Select-String -Pattern \"/dossiers|ElectronicDossier|dossier\"", "OK", winRoot, "pwsh"],
    ["Write-Output \"--- POST /list（6.4a）---\"", "OK", winRoot, "pwsh"],
    ["git commit -m \"review: GET→POST /counts；fire裁决不改\"", "OK", winRoot, "pwsh"],
    ["node -e \"const cases=['C:\\\\\\\\Users\\\\\\\\x']; console.log(cases)\"", "OK", winRoot, "pwsh"],
    ["python -c \"print(b'/Image')\"", "OK", winRoot, "pwsh"],
    ["docker run --rm -v \"C:\\work\\project\\build:/w\" alpine:3.20 sh -c \"ls /w/out/x\"", "OK", winRoot, "pwsh"],
    ["docker run --rm -v \"C:\\outside:/w\" alpine:3.20 sh -c \"ls /w/out/x\"", "FLAG", winRoot, "pwsh"],
    ["cd business-platform-service/business-platform-fire; ..\\..\\mvnw.cmd -o test", "OK", winRoot, "pwsh"],
    ["$base=\"src/main\"; git ls-tree HEAD -- $base/interfaces/rest/contract", "OK", winRoot, "pwsh"],
    ["Get-Content \"C:\\Users\\me\\secret.txt\"", "FLAG", winRoot, "pwsh"],
    ["cd C:\\outside; ..\\secrets.txt", "FLAG", winRoot, "pwsh"],
    ["$L='C:\\outside\\law'; Get-Content \"$L\\..\\..\\secret.txt\"", "FLAG", winRoot, "pwsh"],
    // --- T54：内嵌扫描不能把裸路径后的词法空白并入路径（中英文目录同样适用）---
    ["Test-Path -LiteralPath (Join-Path C:\\work\\project '.tmp')", "OK", winRoot, "pwsh"],
    ["$root='C:\\work\\project'; Test-Path -LiteralPath (Join-Path $root '.tmp')", "OK", winRoot, "pwsh"],
    ["Test-Path -LiteralPath (Join-Path C:\\work\\项目\\思明大队服务器 '.tmp')", "OK", "C:\\work\\项目\\思明大队服务器", "pwsh"],
    ["$root='C:\\work\\项目\\思明大队服务器'; Test-Path -LiteralPath (Join-Path $root '.tmp')", "OK", "C:\\work\\项目\\思明大队服务器", "pwsh"],
    ["Test-Path -LiteralPath (Join-Path C:\\outside '.tmp')", "FLAG", winRoot, "pwsh"]
];

/**
 * [target, root, expectedInside] —— 路径参数的包含判定，含 Windows 大小写不敏感。
 */
const containment: [string, string, boolean][] = [
    ["C:\\work\\project\\src", winRoot, true],
    ["c:\\work\\PROJECT\\src\\a.txt", winRoot, true],
    ["src\\a.txt", winRoot, true],
    ["C:\\tmp\\example.txt", winRoot, false],
    ["..\\secrets.txt", winRoot, false],
    ["C:\\work", winRoot, false],
    ["/etc/passwd", posixRoot, false],
    ["src/x", posixRoot, true],
    ["../x", posixRoot, false],
    ["~/x", posixRoot, false],
    // T41：MSYS 盘符写法与盘符写法互认（Git for Windows 的 bash 里
    // 白名单 `C:\Code` 必须覆盖 `/c/Code/...`，否则每次访问都弹卡片）。
    ["/c/Code/internal/business-platform-server-wt1", "C:\\Code", true],
    ["/c/Code/internal/a.txt", "c:\\code", true],
    ["/cygdrive/c/Code/x", "C:\\Code", true],
    ["C:\\Code\\internal\\a.txt", "/c/Code", true],
    ["/c/Other/x", "C:\\Code", false],
    ["/d/Code/x", "C:\\Code", false],
    ["/c/Code/../Other/x", "C:\\Code", false],
    // 两侧都不是盘符形态：POSIX 语义原样保持（`/c` 是根下的 c 目录）。
    ["/c/Code/x", "/c", true],
    ["/c/Code/x", "/home/me", false]
];

/**
 * 平台临时目录豁免（`os.tmpdir()` 下 DSH 生成的草稿目录）——
 * [value, tempRoot, expectedExempt]。只有临时根下第一层 `dsh-*` / `.dsh-*`
 * 子目录及其子树才豁免。
 */
const tempRootWin = "C:\\Users\\me\\AppData\\Local\\Temp";
const tempExempt: [string, string, boolean][] = [
    // 运行时自身的溢出/工作目录（含子树）。
    ["C:\\Users\\me\\AppData\\Local\\Temp\\dsh-subprocess-h4mBP1", tempRootWin, true],
    ["C:\\Users\\me\\AppData\\Local\\Temp\\dsh-subprocess-h4mBP1\\dsh-subprocess-1-2-abcdef-stdout.log", tempRootWin, true],
    ["C:\\Users\\me\\AppData\\Local\\Temp\\dsh-spill-A1b2C3\\sess\\x.json", tempRootWin, true],
    ["C:\\Users\\me\\AppData\\Local\\Temp\\dsh-k3D9xQ", tempRootWin, true],
    ["C:\\Users\\me\\AppData\\Local\\Temp\\dsh-shell-Ab12Cd\\work", tempRootWin, true],
    ["c:\\users\\me\\appdata\\local\\temp\\DSH-Subprocess-X\\a.log", tempRootWin, true],
    ["/tmp/dsh-shell-Ab12Cd/out.txt", "/tmp", true],
    ["/tmp/.dsh-mkdir-staging/x", "/tmp", true],
    // T41：临时根是盘符形态、值是 MSYS 写法（bash 的 $TMPDIR 呈现）同样豁免。
    ["/c/Users/me/AppData/Local/Temp/dsh-spill-A1b2C3/x.json", tempRootWin, true],
    ["/c/Users/me/AppData/Local/Temp/notes.txt", tempRootWin, false],
    ["/d/Users/me/AppData/Local/Temp/dsh-x/a.log", tempRootWin, false],
    // 不豁免：普通文件与根本身仍受门禁。
    ["C:\\Users\\me\\AppData\\Local\\Temp\\notes.txt", tempRootWin, false],
    ["C:\\Users\\me\\AppData\\Local\\Temp", tempRootWin, false],
    // 不豁免：更深层级的 `dsh-*` 名称，或其他任何位置。
    ["C:\\Users\\me\\AppData\\Local\\Temp\\other-dir\\dsh-subprocess-x", tempRootWin, false],
    ["C:\\tmp\\dsh-subprocess-x\\a.log", tempRootWin, false],
    ["/etc/dsh-subprocess-x/a.log", "/tmp", false],
    ["/tmp/plain/file.txt", "/tmp", false],
    // 不豁免：非绝对路径写法由工作区门禁判定。
    ["~/dsh-subprocess-x/a.log", "/tmp", false],
    ["dsh-subprocess-x/a.log", tempRootWin, false]
];
/**
 * home 写法展开（任务 T3）—— [value, env, expectedExpansion]。
 * `undefined` 表示不是 home 形态或无法解析：门禁按原样判定，使 home 写法
 * 在外部保持 fail-safe。
 */
const homeExpand: [string, Record<string, string | undefined>, string | undefined][] = [
    ["~/x", {HOME: "/home/me"}, "/home/me/x"],
    ["~", {HOME: "/home/me"}, "/home/me"],
    ["~\\x", {USERPROFILE: "C:\\Users\\me"}, "C:\\Users\\me\\x"],
    ["$HOME/secret", {HOME: "/home/me"}, "/home/me/secret"],
    ["${HOME}/secret", {HOME: "/home/me"}, "/home/me/secret"],
    ["%USERPROFILE%\\secret", {USERPROFILE: "C:\\Users\\me"}, "C:\\Users\\me\\secret"],
    ["%userprofile%/x", {USERPROFILE: "C:\\Users\\me"}, "C:\\Users\\me/x"],
    ["$env:USERPROFILE\\x", {USERPROFILE: "C:\\Users\\me"}, "C:\\Users\\me\\x"],
    ["$env:HOMEPATH\\x", {USERPROFILE: "C:\\Users\\me"}, "C:\\Users\\me\\x"],
    ["%HOMEPATH%\\x", {HOME: "/home/me"}, "/home/me\\x"],
    // 完全不是 home 形态。
    ["src/x", {HOME: "/home/me"}, void 0],
    ["/etc/passwd", {HOME: "/home/me"}, void 0],
    // `~user` 是别人的主目录——不在这套写法之内。
    ["~user/x", {HOME: "/home/me"}, void 0],
    // 无法解析的 home（指定了 env 但没有 HOME/USERPROFILE）：fail-safe。
    ["~/x", {}, void 0]
];
/**
 * 内置默认全局白名单 —— [env, expectedDirs]。DSH 运行时与用户 skill 根跟随
 * `DSH_HOME`，共享 agents 根跟随 `DSH_AGENTS_HOME`，否则分别回退 `~/.dsh` /
 * `~/.agents`；join 保留各自路径形态的分隔符语义，与宿主平台无关。
 */
const fallbackBuiltin = [
    join(homedir(), ".dsh", "dsh-runtimes", "dsh-primary-runtime"),
    join(homedir(), ".dsh", "skills"),
    join(homedir(), ".agents")
];
const builtinCases: [Record<string, string | undefined>, string[]][] = [
    [{DSH_HOME: "C:\\Users\\me\\.dsh", DSH_AGENTS_HOME: "C:\\Users\\me\\.agents"}, ["C:\\Users\\me\\.dsh\\dsh-runtimes\\dsh-primary-runtime", "C:\\Users\\me\\.dsh\\skills", "C:\\Users\\me\\.agents"]],
    [{DSH_HOME: "C:\\Users\\me\\.dsh\\", DSH_AGENTS_HOME: "C:\\Users\\me\\.agents\\"}, ["C:\\Users\\me\\.dsh\\dsh-runtimes\\dsh-primary-runtime", "C:\\Users\\me\\.dsh\\skills", "C:\\Users\\me\\.agents"]],
    [{DSH_HOME: "/home/me/.dsh", DSH_AGENTS_HOME: "/home/me/.agents"}, ["/home/me/.dsh/dsh-runtimes/dsh-primary-runtime", "/home/me/.dsh/skills", "/home/me/.agents"]],
    // 未设置（或为空）两个根：回退到宿主自身的 `~/.dsh` 与 `~/.agents`。
    [{}, fallbackBuiltin],
    [{DSH_HOME: "", DSH_AGENTS_HOME: ""}, fallbackBuiltin],
    // 空白值同样视为未设置（宿主规则：空白覆盖绝不能把 home 解析到工作目录）。
    [{DSH_HOME: "   ", DSH_AGENTS_HOME: "   "}, fallbackBuiltin],
    // 波浪号写法按宿主 `expandHomePath` 的同样方式展开。
    [{DSH_HOME: "~/.dsh", DSH_AGENTS_HOME: "~/.agents"}, fallbackBuiltin],
    [{DSH_HOME: "~", DSH_AGENTS_HOME: "~"}, [join(homedir(), "dsh-runtimes", "dsh-primary-runtime"), join(homedir(), "skills"), homedir()]],
    // 两个根独立回退：只设置一个时另一个仍回退到自己的默认根。
    [{DSH_HOME: "C:\\Users\\me\\.dsh"}, ["C:\\Users\\me\\.dsh\\dsh-runtimes\\dsh-primary-runtime", "C:\\Users\\me\\.dsh\\skills", join(homedir(), ".agents")]],
    [{DSH_AGENTS_HOME: "C:\\Users\\me\\agents"}, [join(homedir(), ".dsh", "dsh-runtimes", "dsh-primary-runtime"), join(homedir(), ".dsh", "skills"), "C:\\Users\\me\\agents"]]
];
/** 只读内置资源：附件根跟随 `DSH_HOME`（默认 `~/.dsh`）。 */
const attachmentCases: [Record<string, string | undefined>, string][] = [
    [{DSH_HOME: "C:\\Users\\me\\.dsh"}, "C:\\Users\\me\\.dsh\\attachments\\v1"],
    [{DSH_HOME: "/home/me/.dsh"}, "/home/me/.dsh/attachments/v1"],
    [{}, join(homedir(), ".dsh", "attachments", "v1")]
];
/**
 * 内置 office-kit 输出目录的按会话豁免 —— [owner, env, expectedDir]。
 * owner 用合成会话 ID（真实会话 ID 不应进入仓库）；期望的哈希前缀由宿主
 * `ownerDirectory(owner) = "session-" + sha256(owner) 前 24 位` 独立算出。
 */
const officeKitCases: [string | undefined, Record<string, string | undefined>, string | undefined][] = [
    ["session-11111111-1111-4111-8111-111111111111", {DSH_HOME: "C:\\Users\\me\\.dsh"}, "C:\\Users\\me\\.dsh\\office-kit\\outputs\\session-5531417537be5f99bb40b2cd"],
    ["session-11111111-1111-4111-8111-111111111111", {DSH_HOME: "/home/me/.dsh"}, "/home/me/.dsh/office-kit/outputs/session-5531417537be5f99bb40b2cd"],
    ["session-22222222-2222-4222-8222-222222222222", {DSH_HOME: "C:\\Users\\me\\.dsh"}, "C:\\Users\\me\\.dsh\\office-kit\\outputs\\session-5439336469dcd46cf1003e92"],
    ["session-11111111-1111-4111-8111-111111111111", {}, join(homedir(), ".dsh", "office-kit", "outputs", "session-5531417537be5f99bb40b2cd")],
    ["session-11111111-1111-4111-8111-111111111111", {DSH_HOME: "   "}, join(homedir(), ".dsh", "office-kit", "outputs", "session-5531417537be5f99bb40b2cd")],
    // 没有会话身份就不产生豁免（缺失/空值都 fail-closed）。
    [void 0, {DSH_HOME: "C:\\Users\\me\\.dsh"}, void 0],
    ["", {DSH_HOME: "C:\\Users\\me\\.dsh"}, void 0]
];
/**
 * 敏感文件匹配（任务 T4）—— [value, config, expectedMatchedPattern]。
 * 按 basename 匹配；`allowPatterns` 与 `alwaysPatterns` 可豁免。
 */
const sensitiveCases: [string, SensitiveConfig, string | undefined][] = [
    [".env", {patterns: ["*.env", "*.env.*"], allowPatterns: ["*.env.example"]}, "*.env"],
    ["app.env.local", {patterns: ["*.env", "*.env.*"], allowPatterns: ["*.env.example"]}, "*.env.*"],
    [".env.example", {patterns: ["*.env", "*.env.*"], allowPatterns: ["*.env.example"]}, void 0],
    ["prod.env.sample", {patterns: ["*.env", "*.env.*"], allowPatterns: ["*.env.sample"]}, void 0],
    [".env", {patterns: ["*.env"], allowPatterns: [], alwaysPatterns: ["*.env"]}, void 0],
    ["server.pem", {patterns: ["*.pem"]}, "*.pem"],
    ["id_rsa", {patterns: ["id_rsa*"]}, "id_rsa*"],
    ["notes.txt", {patterns: ["*.env", "*.pem"]}, void 0],
    ["C:\\work\\project\\.env", {patterns: ["*.env"]}, "*.env"],
    ["/home/me/secrets/id_ed25519.pub", {patterns: ["id_ed25519*"]}, "id_ed25519*"]
];
/**
 * 拒绝规则（任务 T5）—— [value, denyList, expectedHitRule]。末尾带分隔符
 * 表示目录前缀包含判定，否则是全路径 glob。
 */
const denyCases: [string, string[], string | undefined][] = [
    ["C:\\secret\\a.txt", ["C:\\secret\\"], "C:\\secret\\"],
    ["C:\\other\\a.txt", ["C:\\secret\\"], void 0],
    ["/etc/passwd", ["/etc/"], "/etc/"],
    ["/etc/passwd", ["*.pem"], void 0],
    ["C:\\work\\project\\x.pem", ["*.pem"], "*.pem"],
    ["/home/me/secrets/id_rsa", ["*/secrets/*"], "*/secrets/*"],
    ["~/secret/a.txt", ["~/secret/"], "~/secret/"],
    // T41：deny 是绝不放行的底线规则，必须跨拼写命中（deny 写盘符、
    // 命令用 Git Bash 的 `/c/...` 写法时不能漏放）。
    ["/c/secret/a.txt", ["C:\\secret\\"], "C:\\secret\\"],
    ["/c/secret/a.pem", ["C:\\secret\\*.pem"], "C:\\secret\\*.pem"],
    ["/c/other/a.pem", ["C:\\secret\\*.pem"], void 0],
    ["/d/secret/a.txt", ["C:\\secret\\"], void 0],
    ["C:\\work\\project\\a.txt", [], void 0],
    ["C:\\work\\project\\a.txt", [""], void 0]
];
/**
 * 通用参数扫描（任务 T8）—— [args, expectedCollectedPaths]。只收集路径形态的
 * 叶子值；纯文本与超长值跳过。
 */
const genericCases: [Record<string, unknown>, string[]][] = [
    [{file_path: "C:\\outside\\x"}, ["C:\\outside\\x"]],
    [{note: "just some text"}, []],
    [{nested: {deep: {path: "/etc/passwd"}}}, ["/etc/passwd"]],
    [{list: ["a", "C:\\outside\\y"]}, ["C:\\outside\\y"]],
    [{big: "C:\\outside\\z" + "x".repeat(5000)}, []],
    [{rel: "src/x"}, []],
    [{note: "echo a=b and 42"}, []],
    [{pattern: "//"}, []],
    [{a: "C:\\outside\\p", b: "C:\\outside\\p"}, ["C:\\outside\\p"]]
];
/**
 * 工作区范围根匹配（任务 T9）—— [a, b, expectedSame]。
 */
const sameCases: [string, string, boolean][] = [
    ["C:\\work\\project", "C:\\work\\project", true],
    ["C:\\work\\project", "c:\\work\\PROJECT\\", true],
    ["/home/me/project", "/home/me/project", true],
    ["C:\\work\\projectA", "C:\\work\\projectB", false],
    ["", "C:\\work", false]
];
/**
 * 正则/注释斜杠片段（任务 T15）—— [value, expectedRegexShaped]。
 * 模式文本绝不能触发门禁；UNC 斜杠写法与根 glob 必须触发。
 */
const slashShapes: [string, boolean][] = [
    ["//", true],
    ["//|x", true],
    ["//)", true],
    ["/* comment */", true],
    ["/*|*", true],
    ["/**", true],
    ["/\\*", true],
    ["/\\d+", true],
    ["//server/share/x", false],
    // 裸 `//server` 没有 share 段：是模式文本，不是路径。
    ["//server", true],
    ["//x", true],
    ["/*", false],
    ["/*glob", false],
    ["/etc/passwd", false],
    ["/foo/bar", false],
    ["src/x", false]
];
/**
 * 形态分类直测 —— [value, expectedShape]。正则字面量/注释碎片/反斜杠
 * 转义序列是模式文本；真实路径形态（abs-path）与硬路径特征永不归入
 * 豁免形态、不可学；路径样词归 soft-path。
 */
const shapeCases: [string, string | undefined][] = [
    ["/^\\//", "regex-literal"],
    ["/^\\d+$/", "regex-literal"],
    ["/foo/", "regex-literal-loose"],
    ["/etc/x", "abs-path"],
    ["/usr/bin/", "abs-path"],
    ["/foo/bar/", "abs-path"],
    ["//", "comment-slash"],
    ["/*", "abs-path"],
    ["C:\\tmp\\x", "abs-path"],
    ["/etc/passwd", "abs-path"],
    ["\\\\target\\\\", "regex-escape"],
    ["\\d", "regex-escape"],
    ["\\", "regex-escape"],
    ["\\\\server\\share", "abs-path"],
    ["foo\\bar", "soft-path"],
    ["src/x", "soft-path"],
    ["hello", undefined]
];
/**
 * 正则形态文本（内嵌片段）直测 —— [value, expectedRegexShaped]。
 * 模式体里嵌着裸绝对路径的混合形态不豁免。
 */
const regexShapedCases: [string, boolean][] = [
    ["/^\\//", true],
    ["/^\\s+,", true],
    ["/^\\// {print}", true],
    ["/etc/x", false],
    ["/x/ /etc/y", false],
    ["C:\\tmp\\x", false]
];
/**
 * 语法层角色直测 —— [command, dialect, [raw, role] 序列]（过滤操作符词）。
 */
const roleCases: [string, ShellDialect, [string, string][]][] = [
    ["echo hi > out.log", "bash", [["echo", "command"], ["hi", "arg"], ["out.log", "redirect-target"]]],
    ["FOO=/etc/x node a.js", "bash", [["FOO=/etc/x", "assign-value"], ["node", "command"], ["a.js", "arg"]]],
    ["awk '/x/' f", "bash", [["awk", "command"], ["'/x/'", "pattern-arg"], ["f", "arg"]]],
    ["Select-String -Pattern '/x/'", "pwsh", [["Select-String", "command"], ["-Pattern", "arg"], ["'/x/'", "pattern-arg"]]],
    ["grep x y # tail", "bash", [["grep", "command"], ["x", "pattern-arg"], ["y", "arg"], ["# tail", "comment"]]]
];
let pass = 0;
let total = 0;
for (const [cmd, expect, root, dialect] of cases) {
    total += 1;
    const got = shellReason(cmd, root, dialect) === undefined ? "OK" : "FLAG";
    const ok = got === expect;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  [${expect}] ${cmd}  => ${got}`);
}
for (const [target, root, expectInside] of containment) {
    total += 1;
    const inside = lexicallyWithin(target, root);
    const ok = inside === expectInside;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  containment ${JSON.stringify(target)} in ${JSON.stringify(root)} => ${inside ? "inside" : "outside"}`);
}
for (const [a, b, expected] of sameCases) {
    total += 1;
    const got = sameLocation(a, b);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  same-location ${JSON.stringify(a)} ~ ${JSON.stringify(b)} => ${got}`);
}
for (const [value, expected] of slashShapes) {
    total += 1;
    const got = isRegexOrCommentSlash(value);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  slash-shape ${JSON.stringify(value)} => ${got}`);
}
for (const [value, expected] of shapeCases) {
    total += 1;
    const got = classifyShape(value);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  shape ${JSON.stringify(value)} => ${JSON.stringify(got)}`);
}
for (const [value, expected] of regexShapedCases) {
    total += 1;
    const got = isRegexShapedText(value);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  regex-shaped ${JSON.stringify(value)} => ${got}`);
}
for (const [command, dialect, expected] of roleCases) {
    total += 1;
    const got = parseShellWords(command, dialect)
        .filter((word) => !/^[|;&()<>]+$/.test(word.raw.trim()) && !/^\d+[<>]$|&>>?$/.test(word.raw.trim()))
        .map((word) => [word.raw, word.role] as [string, string]);
    const ok = JSON.stringify(got) === JSON.stringify(expected);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  roles ${JSON.stringify(command)} => ${JSON.stringify(got)}`);
}
for (const [args, expectedPaths] of genericCases) {
    total += 1;
    const got = genericTargets({name: "mcp__unknown__tool", arguments: args}, winRoot).map((entry) => entry.path);
    const ok = JSON.stringify(got) === JSON.stringify(expectedPaths);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  generic ${JSON.stringify(Object.keys(args))} => ${JSON.stringify(got)}`);
}
for (const [value, denyList, expected] of denyCases) {
    total += 1;
    const got = denyMatch(value, denyList);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  deny ${JSON.stringify(value)} vs ${JSON.stringify(denyList)} => ${JSON.stringify(got)}`);
}
for (const [value, config, expected] of sensitiveCases) {
    total += 1;
    const got = sensitiveMatch(value, config)?.pattern;
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  sensitive ${JSON.stringify(value)} => ${JSON.stringify(got)}`);
}
for (const [value, env, expected] of homeExpand) {
    total += 1;
    const got = expandHomeSpelling(value, env);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  home-expand ${JSON.stringify(value)} => ${JSON.stringify(got)}`);
}
for (const [env, expected] of builtinCases) {
    total += 1;
    const got = builtinAlwaysDirs(env);
    const ok = JSON.stringify(got) === JSON.stringify(expected);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  builtin ${JSON.stringify(env.DSH_HOME ?? "(unset)")} => ${JSON.stringify(got)}`);
}
for (const [env, expected] of attachmentCases) {
    total += 1;
    const got = builtinAttachmentDir(env);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  attachment-dir ${JSON.stringify(env.DSH_HOME ?? "(unset)")} => ${JSON.stringify(got)}`);
}
for (const [owner, env, expected] of officeKitCases) {
    total += 1;
    const got = officeKitSessionOutputDir(owner, env);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  office-kit session ${JSON.stringify(owner ?? "(missing)")} => ${JSON.stringify(got)}`);
}
{
    // 内置 office-kit 输出按会话隔离：同一 DSH_HOME 下只有当前会话的哈希目录命中；
    // 另一会话、outputs/office-kit 根、仅前缀相似的兄弟目录都不因内置规则放行。
    total += 1;
    const env = {DSH_HOME: "C:\\Users\\me\\.dsh"};
    const own = officeKitSessionOutputDir("session-11111111-1111-4111-8111-111111111111", env);
    const other = officeKitSessionOutputDir("session-22222222-2222-4222-8222-222222222222", env);
    const ok = own !== undefined && other !== undefined && lexicallyWithin("C:\\Users\\me\\.dsh\\office-kit\\outputs\\session-5531417537be5f99bb40b2cd\\abc.pdf", own) && lexicallyWithin("c:\\users\\me\\.dsh\\OFFICE-KIT\\outputs\\SESSION-5531417537BE5F99BB40B2CD\\nested\\x.pdf", own) && lexicallyWithin(own, own) && !lexicallyWithin("C:\\Users\\me\\.dsh\\office-kit\\outputs\\session-5439336469dcd46cf1003e92\\abc.pdf", own) && !lexicallyWithin("C:\\Users\\me\\.dsh\\office-kit\\outputs", own) && !lexicallyWithin("C:\\Users\\me\\.dsh\\office-kit", own) && !lexicallyWithin("C:\\Users\\me\\.dsh\\office-kit\\outputs\\session-5531417537be5f99bb40b2cdextra\\x.pdf", own) && !lexicallyWithin(`${other}\\x.pdf`, own);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  office-kit session isolation`);
}
{
    // 用户 skill 根：<DSH_HOME>/skills 与 <DSH_AGENTS_HOME>（整根，包含 AGENTS.md）；
    // 同 home 的其它目录、前缀相似的兄弟目录不因内置规则放行。
    total += 1;
    const dirs = builtinAlwaysDirs({DSH_HOME: "C:\\Users\\me\\.dsh", DSH_AGENTS_HOME: "C:\\Users\\me\\agents"});
    const ok = dirs.length === 3 && lexicallyWithin("C:\\Users\\me\\.dsh\\skills\\my-skill\\SKILL.md", dirs[1]) && lexicallyWithin("C:\\Users\\me\\agents\\skills\\my-skill\\references\\x.md", dirs[2]) && lexicallyWithin("C:\\Users\\me\\agents\\AGENTS.md", dirs[2]) && !lexicallyWithin("C:\\Users\\me\\.dsh\\profiles\\desktop\\x", dirs[1]) && !lexicallyWithin("C:\\Users\\me\\.dsh\\skills-old\\x", dirs[1]) && !lexicallyWithin("C:\\Users\\me\\agents-old\\x", dirs[2]);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  user skill roots coverage`);
}
{
    // 只读内置资源：附件只放行 read/read_image（不放行 glob/grep，避免枚举全局
    // 内容寻址附件）；skill resourceBase 放行读工具；写/编辑/shell 一律不命中。
    const env = {DSH_HOME: "C:\\Users\\me\\.dsh", DSH_AGENTS_HOME: "C:\\Users\\me\\agents"};
    const skillDir = "C:\\Users\\me\\agents\\skills\\my-skill";
    const skillFile = `${skillDir}\\references\\guide.md`;
    const attachment = "C:\\Users\\me\\.dsh\\attachments\\v1\\files\\ab\\digest\\report.pdf";
    const cases: Array<[string, string, boolean]> = [
        ["read", attachment, true],
        ["read_image", attachment, true],
        ["glob", attachment, false],
        ["grep", attachment, false],
        ["write", attachment, false],
        ["edit", attachment, false],
        ["bash", attachment, false],
        ["pwsh", attachment, false],
        ["read", skillFile, true],
        ["read_image", skillFile, true],
        ["glob", skillFile, true],
        ["grep", skillFile, true],
        ["write", skillFile, false],
        ["edit", skillFile, false],
        ["bash", skillFile, false],
        ["pwsh", skillFile, false],
        ["read", "C:\\Users\\me\\.dsh\\profiles\\desktop\\x", false],
        ["read", "C:\\Users\\me\\.dsh\\attachments\\v10\\files\\x", false],
        ["read", `${skillDir}-old\\guide.md`, false]
    ];
    for (const [tool, target, expected] of cases) {
        total += 1;
        const got = builtinReadOnlyAllows(tool, target, [skillDir], env);
        const ok = got === expected;
        if (ok) pass += 1;
        console.log(`${ok ? "PASS" : "FAIL"}  read-only ${tool} ${JSON.stringify(target)} => ${got}`);
    }
}
{
    // 内置运行时目录覆盖其子树（Windows 上大小写不敏感）且不覆盖旁边任何
    // 位置：$DSH_HOME 下的兄弟目录仍受门禁。
    total += 1;
    const [dir] = builtinAlwaysDirs({DSH_HOME: "C:\\Users\\me\\.dsh"});
    const ok = lexicallyWithin("c:\\users\\me\\.dsh\\DSH-Runtimes\\dsh-primary-runtime\\bin\\x.exe", dir) && lexicallyWithin("C:\\Users\\me\\.dsh\\dsh-runtimes\\dsh-primary-runtime", dir) && !lexicallyWithin("C:\\Users\\me\\.dsh\\profiles\\desktop\\x", dir) && !lexicallyWithin("C:\\Users\\me\\.dsh\\dsh-runtimes\\other\\x", dir);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  builtin subtree coverage`);
}
for (const [value, tempRoot, expectExempt] of tempExempt) {
    total += 1;
    const exempt = isPlatformTempTarget(value, tempRoot);
    const ok = exempt === expectExempt;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  temp-exempt ${JSON.stringify(value)} in ${JSON.stringify(tempRoot)} => ${exempt ? "exempt" : "gated"}`);
}
// T41：白名单目录推导跨拼写 —— Windows 宿主上 `/c/Code/a.txt` 必须推导成
// `C:\Code`（卡片显示与白名单条目同拼写，否则两者的 key 永远对不上）。
for (const [target, windowsHost, expected] of [
    ["/c/Code/internal/business-platform-server-wt1", true, "C:\\Code\\internal"],
    ["/c/Code/internal/a.txt", true, "C:\\Code\\internal"],
    ["/c/Code/internal/", true, "C:\\Code\\internal\\"],
    ["C:\\tmp\\a.txt", true, "C:\\tmp"],
    ["/c/Code/internal/a.txt", false, "/c/Code/internal"],
    ["/home/me/a.txt", false, "/home/me"]
] as [string, boolean, string][]) {
    total += 1;
    const got = directoryOf(target, windowsHost);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  directory-of ${JSON.stringify(target)} (windowsHost=${windowsHost}) => ${JSON.stringify(got)}`);
}
{
    // pathReason 对工作区内安全路径保持静默，对 home/逃逸路径报警。
    total += 1;
    const ok = pathReason("src\\a.txt", winRoot, "write target") === undefined && pathReason("~\\x", winRoot, "write target") !== void 0 && pathReason("C:\\tmp\\x", winRoot, "write target") !== void 0;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  pathReason mixed verdicts`);
}
for (const [name, expected] of [["read", "read"], ["read_image", "read"], ["glob", "read"], ["grep", "read"], ["write", "write"], ["edit", "write"], ["bash", "write"], ["pwsh", "write"], ["mcp-fs-write", "write"], ["", "write"]] as [string, string][]) {
    // toolAccessKind：纯读取器归为 read，写入器以及 shell/未知工具归为 write。
    total += 1;
    const got = toolAccessKind(name);
    const ok = got === expected;
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  access-kind ${JSON.stringify(name)} => ${got}`);
}
{
    // pwsh 逗号数组拆分（一词一路径）：引号外逗号切独立词、引号内逗号
    //（`"a,b"`）与 scriptblock 不拆、bash 的 `","` 是词内字符不拆。
    const wordsOf = (cmd: string, dialect: ShellDialect): string[] =>
        parseShellWords(cmd, dialect).filter((word) => word.role !== "comment" && word.role !== "command").map((word) => word.value);
    total += 1;
    const split = wordsOf("Get-ChildItem \"C:\\a\",\"C:\\b\"", "pwsh");
    const ok1 = JSON.stringify(split) === JSON.stringify(["C:\\a", "C:\\b"]);
    if (ok1) pass += 1;
    console.log(`${ok1 ? "PASS" : "FAIL"}  pwsh comma split => ${JSON.stringify(split)}`);
    total += 1;
    const intact = wordsOf("Get-Content \"a,b\"", "pwsh");
    const ok2 = JSON.stringify(intact) === JSON.stringify(["a,b"]);
    if (ok2) pass += 1;
    console.log(`${ok2 ? "PASS" : "FAIL"}  pwsh quoted comma intact => ${JSON.stringify(intact)}`);
    total += 1;
    const bashIntact = wordsOf("echo a,b", "bash");
    const ok3 = JSON.stringify(bashIntact) === JSON.stringify(["a,b"]);
    if (ok3) pass += 1;
    console.log(`${ok3 ? "PASS" : "FAIL"}  bash comma intact => ${JSON.stringify(bashIntact)}`);
    total += 1;
    const script = wordsOf("Where-Object { $x -notmatch 'a' }", "pwsh");
    const ok4 = script.some((value) => value.includes("-notmatch"));
    if (ok4) pass += 1;
    console.log(`${ok4 ? "PASS" : "FAIL"}  pwsh scriptblock not split => ${JSON.stringify(script)}`);
}
{
    // 命令名归属与归一（basename + pwsh 小写）：词挂所属命令段的归一命令名。
    total += 1;
    const bashNames = parseShellWords("/usr/bin/grep x /etc/y", "bash").filter((word) => word.role !== "comment").map((word) => word.commandName);
    const ok1 = bashNames.every((name) => name === "grep");
    if (ok1) pass += 1;
    console.log(`${ok1 ? "PASS" : "FAIL"}  bash command name => ${JSON.stringify(bashNames)}`);
    total += 1;
    const pwshNames = parseShellWords("Get-ChildItem \"C:\\a\"", "pwsh").filter((word) => word.role !== "comment").map((word) => word.commandName);
    const ok2 = pwshNames.every((name) => name === "get-childitem");
    if (ok2) pass += 1;
    console.log(`${ok2 ? "PASS" : "FAIL"}  pwsh command name => ${JSON.stringify(pwshNames)}`);
    total += 1;
    const pipeNames = parseShellWords("cat a | grep b", "bash")
        .filter((word) => word.role !== "comment" && word.raw !== "|" && word.raw !== ";")
        .map((word) => `${word.value}=>${word.commandName}`);
    const ok3 = pipeNames.join(",") === "cat=>cat,a=>cat,grep=>grep,b=>grep";
    if (ok3) pass += 1;
    console.log(`${ok3 ? "PASS" : "FAIL"}  pipeline command names => ${JSON.stringify(pipeNames)}`);
}
{
    // pwsh 比较运算符（`-match`/`-notmatch`/`-like`/`-notlike`）右侧的字符串
    // 是模式文本（pattern-arg）：反斜杠转义序列不是 UNC 路径，T46 起不再产生
    // 路径条目（生产数据里 `Where-Object { $_.FullName -notmatch '\\target\\' }`
    // 曾以 regex-escape 形态误弹卡片 9 次）。**角色**仍可查，用于确认它走的是
    // pattern-arg 而不是普通 arg。
    total += 1;
    const patternWords = parseShellWords("Where-Object { $_.FullName -notmatch '\\\\target\\\\' }", "pwsh");
    const patternWord = patternWords.find((word) => word.value.includes("target") || word.maskedValue?.includes("target"));
    // AST 把 scriptblock 作为整词时不再拆出独立的 pattern-arg；由掩码保证 target 不再是路径候选。
    const roleOk = patternWord === void 0
        || (patternWord.role === "pattern-arg" && patternWord.shape === "regex-escape")
        || (patternWord.role === "arg" && patternWord.maskedValue !== void 0 && !patternWord.maskedValue.includes("target"));
    if (roleOk) pass += 1;
    console.log(`${roleOk ? "PASS" : "FAIL"}  pwsh operator pattern-arg role => ${patternWord?.role}/${patternWord?.shape}`);

    total += 1;
    const patternEntries = shellEntries("Where-Object { $_.FullName -notmatch '\\\\target\\\\' }", winRoot, "pwsh");
    const noRegexEscape = patternEntries.every((item) => !item.path.includes("target"));
    if (noRegexEscape) pass += 1;
    console.log(`${noRegexEscape ? "PASS" : "FAIL"}  regex-escape pattern is not a path => ${JSON.stringify(patternEntries.map((item) => item.path))}`);

    // 回归：硬路径 UNC 写法**不受**上述豁免影响（`\\server\share\x` 是真实路径）。
    total += 1;
    const uncStill = shellEntries("type '\\\\server\\share\\x'", winRoot, "pwsh").some((item) => item.outside === true);
    if (uncStill) pass += 1;
    console.log(`${uncStill ? "PASS" : "FAIL"}  hard UNC still flagged`);
}

// --- T47：判定分支词汇（rule）与数据源（scanSource）逐条可查 ---
{
    const cases: [string, string, string, string][] = [
        ["pwsh", "type C:\\Windows\\win.ini", "C:\\Windows\\win.ini", PATH_RULE.absolute],
        ["pwsh", "cat ../outside/x", "../outside/x", PATH_RULE.escape],
        ["pwsh", "cat ~/secret", "secret", PATH_RULE.home],
        ["pwsh", "cmd /c \"mvnw.cmd -o test\"", "/c", ""]
    ];
    for (const [dialect, command, token, rule] of cases) {
        total += 1;
        const entries = shellEntries(command, winRoot, dialect as ShellDialect);
        const hit = entries.find((entry) => entry.path === token || entry.path.endsWith(token));
        const ok = rule === "" ? hit === void 0 : hit !== void 0 && hit.rule === rule;
        if (ok) pass += 1;
        console.log(`${ok ? "PASS" : "FAIL"}  path rule ${rule === "" ? "(none: command switch)" : rule} => ${JSON.stringify(entries.map((entry) => [entry.path, entry.rule, entry.scanSource]))}`);
    }
    total += 1;
    // T53：pattern 是正则/文本，不是文件路径；只扫搜索 path 参数。
    const searchPattern = scanTargets({name: "grep", arguments: {pattern: "/etc/passwd", path: winRoot}}, winRoot)
        .find((entry) => entry.scanSource === "search-pattern");
    const searchPath = scanTargets({name: "grep", arguments: {pattern: "x", path: "/etc/passwd"}}, "/home/me/project")
        .find((entry) => entry.path === "/etc/passwd" && entry.outside === true);
    if (searchPattern === void 0 && searchPath !== void 0) pass += 1;
    console.log(`${searchPattern === void 0 && searchPath !== void 0 ? "PASS" : "FAIL"}  search pattern is not a path; search path still flags`);
    total += 1;
    const genericRule = genericTargets({name: "mcp__unknown__tool", arguments: {target: "C:\\Windows\\win.ini"}}, winRoot)[0];
    if (genericRule !== void 0 && genericRule.rule === PATH_RULE.absolute && genericRule.scanSource === "generic") pass += 1;
    console.log(`${genericRule === void 0 ? "FAIL" : "PASS"}  generic rule => ${JSON.stringify(genericRule)}`);
}
console.log(`${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
