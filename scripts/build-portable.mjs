/**
 * scripts/build-portable.mjs —— 生成可以直接转发给别人用的便携版（Windows x64）。
 *
 * 运行：双击项目根目录的「打包.bat」，或者 node scripts/build-portable.mjs
 * 产物：dist/Kwikwai/（解压即用的目录）与 dist/Kwikwai-便携版.zip
 *
 * 便携版里有什么：
 *   Kwikwai.exe   启动器（用 Windows 自带的 C# 编译器现场编译，几十 KB）
 *   启动.bat           备用启动方式（万一 exe 被杀毒软件拦了）
 *   runtime/node.exe  Node 运行时（复制本机正在用的这一份），朋友不需要另装 Node
 *   server.js、package.json、src/、web/、node_modules/   程序本体
 *   data/config.json  **去掉了 API Key** 的配置（模型名等沿用本机设置）
 *   使用说明.txt
 *
 * 刻意**不**带的东西：你的课程/课件/对话（data/ 下除 config.json 以外的全部）、
 * API Key、tmp/、docs/、scripts/、开发说明（AGENTS.md、PLAN.md）。
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const OUT = path.join(DIST, 'Kwikwai');
const ZIP = path.join(DIST, 'Kwikwai-便携版.zip');

const step = (msg) => console.log(`\n▶ ${msg}`);
const fail = (msg) => {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
};

if (process.platform !== 'win32') fail('便携版只能在 Windows 上打包（启动器与渲染引擎都是 Windows 版）。');

// ── 0. 前置检查
step('检查依赖');
if (!existsSync(path.join(ROOT, 'node_modules', '@deepseek-ai', 'libreoffice-kit'))) {
  fail('没有找到 node_modules\\@deepseek-ai\\libreoffice-kit。请先在项目目录执行 npm install。');
}
for (const f of ['server.js', 'package.json', 'src', 'web']) {
  if (!existsSync(path.join(ROOT, f))) fail(`缺少 ${f}，请在项目根目录运行。`);
}

// ── 1. 清空输出目录
step('准备输出目录 dist\\Kwikwai');
await fs.rm(OUT, { recursive: true, force: true });
await fs.rm(ZIP, { force: true });
await fs.mkdir(OUT, { recursive: true });

// ── 2. 复制程序本体
step('复制程序文件（node_modules 约 200MB，需要一点时间）');
for (const item of ['server.js', 'package.json', 'src', 'web', 'node_modules']) {
  await fs.cp(path.join(ROOT, item), path.join(OUT, item), { recursive: true });
  console.log(`  ✓ ${item}`);
}

// ── 3. 配置：沿用本机设置，但**清空 API Key**
step('写入配置（已清空 API Key）');
await fs.mkdir(path.join(OUT, 'data'), { recursive: true });
let cfg = {};
try {
  cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'data', 'config.json'), 'utf8'));
} catch {
  cfg = {};
}
cfg.apiKey = '';
await fs.writeFile(path.join(OUT, 'data', 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
const port = Number(cfg.port) || 5178;
console.log(`  ✓ data\\config.json（端口 ${port}，API Key 为空）`);

// ── 4. Node 运行时
step('复制 Node 运行时');
await fs.mkdir(path.join(OUT, 'runtime'), { recursive: true });
await fs.copyFile(process.execPath, path.join(OUT, 'runtime', 'node.exe'));
console.log(`  ✓ runtime\\node.exe（${process.version}，来自 ${process.execPath}）`);

// ── 5. 备用启动脚本
const bat = [
  '@echo off',
  'rem Kwikwai backup launcher (use this if Kwikwai.exe is blocked)',
  'cd /d "%~dp0"',
  'start "Kwikwai server" cmd /k "chcp 65001 >nul & runtime\\node.exe server.js"',
  'timeout /t 3 /nobreak >nul',
  `start "" "http://127.0.0.1:${port}"`,
  '',
].join('\r\n');
await fs.writeFile(path.join(OUT, '启动.bat'), bat, 'utf8');

// ── 6. 编译启动器 exe（Windows 自带的 .NET Framework C# 编译器）
step('编译启动器 Kwikwai.exe');
const windir = process.env.WINDIR || 'C:\\Windows';
const csc = [
  path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
].find((p) => existsSync(p));

const LAUNCHER_CS = String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

[assembly: System.Reflection.AssemblyTitle("Kwikwai")]
[assembly: System.Reflection.AssemblyProduct("Kwikwai 快学")]

class Launcher
{
    static int Main()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        Console.Title = "Kwikwai（关闭此窗口即停止）";

        int port = 5178;
        try
        {
            string cfg = Path.Combine(dir, "data", "config.json");
            if (File.Exists(cfg))
            {
                Match m = Regex.Match(File.ReadAllText(cfg), "\"port\"\\s*:\\s*(\\d+)");
                if (m.Success) port = int.Parse(m.Groups[1].Value);
            }
        }
        catch { }
        string url = "http://127.0.0.1:" + port;

        if (PortOpen(port))
        {
            Console.WriteLine("Kwikwai 已经在运行，正在打开浏览器……");
            Open(url);
            Thread.Sleep(1500);
            return 0;
        }

        string node = Path.Combine(dir, "runtime", "node.exe");
        if (!File.Exists(node))
        {
            Console.WriteLine("找不到 runtime\\node.exe，文件可能没有完整解压。按任意键关闭。");
            Console.ReadKey();
            return 1;
        }

        ProcessStartInfo psi = new ProcessStartInfo(node, "server.js");
        psi.UseShellExecute = false;
        psi.WorkingDirectory = dir;
        Process proc = Process.Start(psi);
        Console.WriteLine("正在启动 Kwikwai……启动后会自动打开浏览器。");
        Console.WriteLine("使用期间请不要关闭这个窗口；关闭它就会停止服务。");
        Console.WriteLine();

        for (int i = 0; i < 80 && !proc.HasExited; i++)
        {
            if (PortOpen(port)) { Open(url); break; }
            Thread.Sleep(500);
        }

        proc.WaitForExit();
        if (proc.ExitCode != 0)
        {
            Console.WriteLine();
            Console.WriteLine("服务意外退出（代码 " + proc.ExitCode + "）。上面的信息可以截图发给作者。按任意键关闭。");
            Console.ReadKey();
        }
        return proc.ExitCode;
    }

    static bool PortOpen(int port)
    {
        try
        {
            using (TcpClient c = new TcpClient())
            {
                IAsyncResult r = c.BeginConnect("127.0.0.1", port, null, null);
                bool ok = r.AsyncWaitHandle.WaitOne(300);
                if (ok) c.EndConnect(r);
                return ok && c.Connected;
            }
        }
        catch { return false; }
    }

    static void Open(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }
}
`;

let exeOk = false;
if (!csc) {
  console.warn('  ! 没找到 Windows 自带的 C# 编译器（csc.exe），跳过 exe，便携版里用「启动.bat」启动。');
} else {
  const csFile = path.join(DIST, 'Launcher.cs');
  // 带 BOM 的 UTF-8，csc 才能正确识别中文字符串
  await fs.writeFile(csFile, `\uFEFF${LAUNCHER_CS}`, 'utf8');
  try {
    execFileSync(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${path.join(OUT, 'Kwikwai.exe')}`, csFile], {
      stdio: 'inherit',
    });
    exeOk = true;
    console.log('  ✓ Kwikwai.exe');
  } catch {
    console.warn('  ! 编译启动器失败，便携版里用「启动.bat」启动。');
  }
  await fs.rm(csFile, { force: true });
}

// ── 7. 使用说明
const readme = `Kwikwai 快学 —— 便携版

【怎么打开】
1. 把整个压缩包解压到一个文件夹里（路径里最好不要有特殊符号）。不要在压缩包里直接双击运行。
2. 双击 ${exeOk ? 'Kwikwai.exe' : '启动.bat'}。会弹出一个黑色窗口，几秒后自动打开浏览器。
${exeOk ? '   （如果 Kwikwai.exe 被杀毒软件拦截，可以改用「启动.bat」，效果一样。）\n' : ''}3. 使用期间不要关闭那个黑色窗口；关掉它就停止了。
4. 浏览器没有自动打开的话，手动访问：http://127.0.0.1:${port}

【第一次使用】
本程序调用 DeepSeek 的模型来翻译和讲解课件，需要你自己的 DeepSeek API Key：
1. 到 https://platform.deepseek.com 注册并创建 API Key（按用量付费）。
2. 打开程序后点右上角「设置」，把 API Key 填进去保存。

【基本用法】
左侧「新建课程」→「导入课件」（支持 PDF / PPTX）→ 程序会自动出页面图、按内容分成几个部分、逐页生成翻译和讲解。
右侧是讲解，课件下方可以就当前页或整个部分提问。

【常见问题】
- 顶栏显示「渲染引擎 不可用」、导入后没有页面图：
  请安装微软 VC++ 运行库（Microsoft Visual C++ 2015-2022 Redistributable，x64），装完重新打开程序。
- 提示端口被占用：说明程序已经开着，直接访问上面的地址即可。
- 你的课件和对话都保存在本文件夹的 data 目录里，换电脑时把整个文件夹拷走即可。
`;
await fs.writeFile(path.join(OUT, '使用说明.txt'), `\uFEFF${readme.replace(/\n/g, '\r\n')}`, 'utf8');

// ── 8. 压缩
step('压缩成 zip（200MB 左右，可能要一两分钟）');
let zipOk = false;
try {
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${OUT}' -DestinationPath '${ZIP}' -CompressionLevel Optimal -Force`],
    { stdio: 'inherit' },
  );
  const { size } = await fs.stat(ZIP);
  console.log(`  ✓ ${ZIP}（${(size / 1024 / 1024).toFixed(0)} MB）`);
  zipOk = true;
} catch {
  console.warn(`  ! 压缩失败。可以手动把 ${OUT} 这个文件夹压缩后转发。`);
}

console.log(
  zipOk
    ? '\n完成。把 dist\\Kwikwai-便携版.zip 发给朋友即可（里面不含你的 API Key 和课件数据）。'
    : `\n完成（未能自动压缩）。请把 ${OUT} 整个文件夹压缩后发给朋友（里面不含你的 API Key 和课件数据）。`,
);
