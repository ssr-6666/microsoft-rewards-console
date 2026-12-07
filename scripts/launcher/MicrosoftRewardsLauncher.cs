using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class Program
{
    private const int DefaultPort = 3010;
    private const string AppTitle = "Microsoft Rewards 助手";

    [STAThread]
    private static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        int port = DefaultPort;
        for (int i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == "--port")
            {
                int parsed;
                if (int.TryParse(args[i + 1], out parsed) && parsed > 0 && parsed < 65536)
                {
                    port = parsed;
                }
            }
        }

        string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
        string serverScript = Path.Combine(baseDir, "scripts", "webui", "server.js");
        if (!File.Exists(serverScript))
        {
            MessageBox.Show(
                "未找到控制台服务端脚本：\n" + serverScript + "\n\n请确认不要将 EXE 单独移出程序文件夹（如需放桌面请使用快捷方式）。",
                AppTitle,
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return;
        }

        string baseUrl = "http://127.0.0.1:" + port;
        string healthUrl = baseUrl + "/api/health";

        if (!IsServerHealthy(healthUrl, 1200))
        {
            string nodeExe = ResolveNodeExe(baseDir);
            if (string.IsNullOrEmpty(nodeExe))
            {
                MessageBox.Show(
                    "未检测到 Node.js 运行环境。\n\n请确保便携版目录中包含 runtime\\node.exe，或在本机安装 Node.js 24+ 后重试。",
                    AppTitle,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            string errOutput;
            if (!StartServer(nodeExe, baseDir, serverScript, port, healthUrl, out errOutput))
            {
                string detail = string.IsNullOrWhiteSpace(errOutput)
                    ? "请检查 127.0.0.1:" + port + " 端口或运行 start-console.bat 排查。"
                    : errOutput.Trim();
                MessageBox.Show(
                    "本地控制台服务启动失败：\n\n" + detail,
                    AppTitle,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }
        }

        OpenAppWindow(baseUrl);
    }

    private static string ResolveNodeExe(string baseDir)
    {
        string[] directCandidates = new[]
        {
            Path.Combine(baseDir, "runtime", "node.exe"),
            Path.Combine(baseDir, "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "fnm", "aliases", "default", "node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe")
        };

        foreach (string c in directCandidates)
        {
            if (!string.IsNullOrEmpty(c) && File.Exists(c))
            {
                return c;
            }
        }

        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (string dir in pathEnv.Split(';'))
        {
            string trimmed = dir.Trim().Trim('"');
            if (string.IsNullOrEmpty(trimmed)) continue;
            try
            {
                string candidate = Path.Combine(trimmed, "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch
            {
            }
        }

        return null;
    }

    private static bool IsServerHealthy(string healthUrl, int timeoutMs)
    {
        try
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(healthUrl);
            req.Method = "GET";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null; // 强制直连本机回环地址，绕过系统代理/梯子
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            {
                if (resp.StatusCode != HttpStatusCode.OK) return false;
                using (Stream stream = resp.GetResponseStream())
                {
                    if (stream == null) return false;
                    using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        string body = reader.ReadToEnd();
                        return body.Contains("\"ok\":true") && body.Contains("\"state\":");
                    }
                }
            }
        }
        catch
        {
            return false;
        }
    }

    private static bool StartServer(
        string nodeExe,
        string baseDir,
        string serverScript,
        int port,
        string healthUrl,
        out string errOutput
    )
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + serverScript + "\" --port " + port,
                WorkingDirectory = baseDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };

            string nodeDir = Path.GetDirectoryName(nodeExe);
            if (!string.IsNullOrEmpty(nodeDir))
            {
                string existingPath = psi.EnvironmentVariables["PATH"] ?? string.Empty;
                psi.EnvironmentVariables["PATH"] = nodeDir + ";" + existingPath;
            }

            Process proc = new Process { StartInfo = psi };
            proc.Start();

            for (int i = 0; i < 32; i++)
            {
                if (IsServerHealthy(healthUrl, 800))
                {
                    errOutput = string.Empty;
                    return true;
                }
                if (proc.HasExited)
                {
                    Thread.Sleep(150);
                    if (IsServerHealthy(healthUrl, 800))
                    {
                        errOutput = string.Empty;
                        return true;
                    }
                    errOutput = "控制台后台进程提前退出（退出码 " + proc.ExitCode + "），请运行 start-console.bat 排查。";
                    return false;
                }
                Thread.Sleep(250);
            }

            errOutput = "等待服务响应超时（8 秒）。";
            return false;
        }
        catch (Exception ex)
        {
            errOutput = ex.Message;
            return false;
        }
    }

    private static void OpenAppWindow(string url)
    {
        string[] browserCandidates = new[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft", "Edge", "Application", "msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft", "Edge", "Application", "msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Google", "Chrome", "Application", "chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Google", "Chrome", "Application", "chrome.exe")
        };

        foreach (string browser in browserCandidates)
        {
            if (!string.IsNullOrEmpty(browser) && File.Exists(browser))
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = browser,
                    Arguments = "--app=" + url + " --window-size=1180,820",
                    UseShellExecute = true
                });
                return;
            }
        }

        Process.Start(new ProcessStartInfo
        {
            FileName = url,
            UseShellExecute = true
        });
    }
}
