// dsh-min thin launcher (Windows).
//
// Compiled with the in-box csc.exe (C# 5): no .NET SDK, no NuGet, no wrapper
// runtime. It finds node on PATH, forwards argv verbatim and returns the child
// exit code, so `dsh-min.exe -p "..."` behaves exactly like the mjs entry.
//
// Layouts accepted:
//   <root>/dsh-min.exe + <root>/bin/dsh-min.mjs   (installed prefix)
//   <root>/dist/dsh-min.exe + <root>/bin/...      (build output)

using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;

internal static class Launcher
{
    private static int Main(string[] args)
    {
        string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        string entry = FindEntry(exeDir);
        if (entry == null)
        {
            Console.Error.WriteLine("dsh-min: cannot find bin/dsh-min.mjs next to the launcher");
            return 2;
        }

        string node = FindNode();
        if (node == null)
        {
            Console.Error.WriteLine("dsh-min: node >= 22.19 is required; install Node.js and retry");
            return 127;
        }

        ProcessStartInfo start = new ProcessStartInfo();
        start.FileName = node;
        start.Arguments = Quote(entry) + Suffix(args);
        start.UseShellExecute = false;
        start.WorkingDirectory = Environment.CurrentDirectory;

        try
        {
            using (Process child = Process.Start(start))
            {
                if (child == null) return 127;
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("dsh-min: failed to start node: " + error.Message);
            return 127;
        }
    }

    private static string FindEntry(string exeDir)
    {
        string local = Path.Combine(exeDir, "bin", "dsh-min.mjs");
        if (File.Exists(local)) return local;
        string parent = Path.GetFullPath(Path.Combine(exeDir, ".."));
        string sibling = Path.Combine(parent, "bin", "dsh-min.mjs");
        if (File.Exists(sibling)) return sibling;
        return null;
    }

    private static string FindNode()
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        string[] names = new string[] { "node.exe", "node" };
        foreach (string dir in path.Split(Path.PathSeparator))
        {
            if (dir.Length == 0) continue;
            foreach (string name in names)
            {
                string candidate = Path.Combine(dir, name);
                if (File.Exists(candidate)) return candidate;
            }
        }
        return "node.exe";
    }

    private static string Suffix(string[] args)
    {
        if (args.Length == 0) return "";
        return " " + string.Join(" ", Array.ConvertAll(args, Quote));
    }

    // Windows command-line quoting: wrap in quotes and escape inner quotes.
    private static string Quote(string value)
    {
        string escaped = value.Replace("\"", "\\\"");
        return "\"" + escaped + "\"";
    }
}
