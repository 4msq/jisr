using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace InputHelper;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    public static void Main(string[] args)
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        // If invoked with --oneshot <json>, run one command and exit
        if (args.Length >= 2 && args[0] == "--oneshot")
        {
            HandleLine(args[1]);
            return;
        }

        string? line;
        while ((line = Console.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            HandleLine(line);
        }
    }

    private static void HandleLine(string line)
    {
        long? id = null;
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.TryGetProperty("id", out var idProp) && idProp.ValueKind == JsonValueKind.Number)
            {
                id = idProp.GetInt64();
            }

            var cmd = root.GetProperty("cmd").GetString();
            object? result = cmd switch
            {
                "monitors" => GetMonitors(),
                "move" => DoMove(root),
                "button" => DoButton(root),
                "wheel" => DoWheel(root),
                "key" => DoKey(root),
                "text" => DoText(root),
                "desktopState" => GetDesktopState(),
                "cursorPos" => GetCursorPosInfo(),
                _ => throw new InvalidOperationException($"Unknown command: {cmd}")
            };

            WriteResponse(new { id, ok = true, data = result });
        }
        catch (Exception ex)
        {
            WriteResponse(new { id, ok = false, error = ex.Message });
        }
    }

    private static void WriteResponse(object payload)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(payload, JsonOpts));
        Console.Out.Flush();
    }

    private static object GetCursorPosInfo()
    {
        Native.GetCursorPos(out var pt);
        return new { x = pt.X, y = pt.Y };
    }

    private static object DoMove(JsonElement root)
    {
        int x = root.GetProperty("x").GetInt32();
        int y = root.GetProperty("y").GetInt32();
        if (!Native.SetCursorPos(x, y))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "SetCursorPos failed");
        }
        return new { x, y };
    }

    private static object DoButton(JsonElement root)
    {
        int x = root.GetProperty("x").GetInt32();
        int y = root.GetProperty("y").GetInt32();
        string btn = root.GetProperty("btn").GetString() ?? "left";
        string action = root.GetProperty("action").GetString() ?? "down";

        Native.SetCursorPos(x, y);

        uint flags = (btn, action) switch
        {
            ("left", "down") => Native.MOUSEEVENTF_LEFTDOWN,
            ("left", "up") => Native.MOUSEEVENTF_LEFTUP,
            ("right", "down") => Native.MOUSEEVENTF_RIGHTDOWN,
            ("right", "up") => Native.MOUSEEVENTF_RIGHTUP,
            ("middle", "down") => Native.MOUSEEVENTF_MIDDLEDOWN,
            ("middle", "up") => Native.MOUSEEVENTF_MIDDLEUP,
            _ => throw new ArgumentException($"Invalid button/action: {btn}/{action}")
        };

        var input = new Native.INPUT
        {
            type = Native.INPUT_MOUSE,
            u = new Native.InputUnion
            {
                mi = new Native.MOUSEINPUT { dwFlags = flags }
            }
        };
        SendInputs(new[] { input });
        return new { x, y, btn, action };
    }

    private static object DoWheel(JsonElement root)
    {
        int x = root.GetProperty("x").GetInt32();
        int y = root.GetProperty("y").GetInt32();
        double dy = root.TryGetProperty("dy", out var dyProp) ? dyProp.GetDouble() : 0;
        double dx = root.TryGetProperty("dx", out var dxProp) ? dxProp.GetDouble() : 0;

        Native.SetCursorPos(x, y);

        var inputs = new List<Native.INPUT>();
        if (Math.Abs(dy) > 0.001)
        {
            inputs.Add(new Native.INPUT
            {
                type = Native.INPUT_MOUSE,
                u = new Native.InputUnion
                {
                    mi = new Native.MOUSEINPUT
                    {
                        dwFlags = Native.MOUSEEVENTF_WHEEL,
                        mouseData = (uint)(int)Math.Round(dy * 120.0)
                    }
                }
            });
        }
        if (Math.Abs(dx) > 0.001)
        {
            inputs.Add(new Native.INPUT
            {
                type = Native.INPUT_MOUSE,
                u = new Native.InputUnion
                {
                    mi = new Native.MOUSEINPUT
                    {
                        dwFlags = Native.MOUSEEVENTF_HWHEEL,
                        mouseData = (uint)(int)Math.Round(dx * 120.0)
                    }
                }
            });
        }

        if (inputs.Count > 0)
        {
            SendInputs(inputs.ToArray());
        }
        return new { x, y, dx, dy };
    }

    private static object DoKey(JsonElement root)
    {
        ushort vk = (ushort)root.GetProperty("vk").GetInt32();
        string action = root.GetProperty("action").GetString() ?? "down";

        uint flags = action == "up" ? Native.KEYEVENTF_KEYUP : 0;
        if (IsExtendedKey(vk))
        {
            flags |= Native.KEYEVENTF_EXTENDEDKEY;
        }

        var input = new Native.INPUT
        {
            type = Native.INPUT_KEYBOARD,
            u = new Native.InputUnion
            {
                ki = new Native.KEYBDINPUT
                {
                    wVk = vk,
                    wScan = (ushort)Native.MapVirtualKeyW(vk, 0),
                    dwFlags = flags
                }
            }
        };
        SendInputs(new[] { input });
        return new { vk, action };
    }

    private static object DoText(JsonElement root)
    {
        string text = root.GetProperty("s").GetString() ?? string.Empty;
        if (text.Length == 0) return new { count = 0 };

        var inputs = new List<Native.INPUT>(text.Length * 2);
        foreach (char ch in text)
        {
            if (ch == '\r') continue;
            if (ch == '\n')
            {
                // Send Enter VK
                inputs.Add(new Native.INPUT
                {
                    type = Native.INPUT_KEYBOARD,
                    u = new Native.InputUnion
                    {
                        ki = new Native.KEYBDINPUT { wVk = 0x0D, dwFlags = 0 }
                    }
                });
                inputs.Add(new Native.INPUT
                {
                    type = Native.INPUT_KEYBOARD,
                    u = new Native.InputUnion
                    {
                        ki = new Native.KEYBDINPUT { wVk = 0x0D, dwFlags = Native.KEYEVENTF_KEYUP }
                    }
                });
                continue;
            }

            inputs.Add(new Native.INPUT
            {
                type = Native.INPUT_KEYBOARD,
                u = new Native.InputUnion
                {
                    ki = new Native.KEYBDINPUT
                    {
                        wVk = 0,
                        wScan = ch,
                        dwFlags = Native.KEYEVENTF_UNICODE
                    }
                }
            });
            inputs.Add(new Native.INPUT
            {
                type = Native.INPUT_KEYBOARD,
                u = new Native.InputUnion
                {
                    ki = new Native.KEYBDINPUT
                    {
                        wVk = 0,
                        wScan = ch,
                        dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP
                    }
                }
            });
        }

        if (inputs.Count > 0)
        {
            SendInputs(inputs.ToArray());
        }
        return new { count = text.Length };
    }

    private static void SendInputs(Native.INPUT[] inputs)
    {
        uint sent = Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Native.INPUT>());
        if (sent == 0)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "SendInput failed");
        }
    }

    private static bool IsExtendedKey(ushort vk) => vk switch
    {
        0x21 or 0x22 or 0x23 or 0x24 or // PageUp, PageDown, End, Home
        0x25 or 0x26 or 0x27 or 0x28 or // Left, Up, Right, Down
        0x2D or 0x2E or                 // Insert, Delete
        0x5B or 0x5C or 0x5D or         // LWin, RWin, Apps
        0x6F or 0x90 or                 // Numpad /, NumLock
        0xA3 or 0xA5                    // RControl, RAlt
            => true,
        _ => false
    };

    private static object GetDesktopState()
    {
        string desktopName = "Unknown";
        bool secureDesktop = false;

        IntPtr hDesktop = Native.OpenInputDesktop(0, false, Native.DESKTOP_READOBJECTS);
        if (hDesktop == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            secureDesktop = true;
            desktopName = $"Locked/Error({err})";
        }
        else
        {
            try
            {
                var buf = new byte[256];
                if (Native.GetUserObjectInformationW(hDesktop, Native.UOI_NAME, buf, buf.Length, out int len))
                {
                    desktopName = Encoding.Unicode.GetString(buf, 0, Math.Max(0, len - 2));
                }
                secureDesktop = !string.Equals(desktopName, "Default", StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                Native.CloseDesktop(hDesktop);
            }
        }

        bool foregroundElevated = false;
        IntPtr hwnd = Native.GetForegroundWindow();
        if (hwnd != IntPtr.Zero)
        {
            Native.GetWindowThreadProcessId(hwnd, out uint pid);
            if (pid != 0)
            {
                foregroundElevated = IsProcessElevated(pid);
            }
        }

        bool selfElevated = IsProcessElevated((uint)Environment.ProcessId);

        return new
        {
            desktopName,
            secureDesktop,
            foregroundElevated,
            selfElevated
        };
    }

    private static bool IsProcessElevated(uint pid)
    {
        IntPtr hProc = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (hProc == IntPtr.Zero)
        {
            // Access denied likely means elevated/protected process
            return Marshal.GetLastWin32Error() == 5;
        }
        try
        {
            if (!Native.OpenProcessToken(hProc, Native.TOKEN_QUERY, out IntPtr hToken))
            {
                return false;
            }
            try
            {
                int elevation = 0;
                int size = Marshal.SizeOf<int>();
                if (Native.GetTokenInformation(hToken, Native.TokenElevation, ref elevation, size, out _))
                {
                    return elevation != 0;
                }
                return false;
            }
            finally
            {
                Native.CloseHandle(hToken);
            }
        }
        finally
        {
            Native.CloseHandle(hProc);
        }
    }

    private static List<MonitorInfoDto> GetMonitors()
    {
        var friendlyNames = GetFriendlyNamesByGdiDevice();
        var list = new List<MonitorInfoDto>();

        bool Callback(IntPtr hMonitor, IntPtr hdcMonitor, ref Native.RECT lprcMonitor, IntPtr dwData)
        {
            var mi = new Native.MONITORINFOEX();
            mi.cbSize = Marshal.SizeOf<Native.MONITORINFOEX>();
            if (!Native.GetMonitorInfoW(hMonitor, ref mi))
            {
                return true;
            }

            string deviceName = mi.szDevice.TrimEnd('\0');
            bool isPrimary = (mi.dwFlags & Native.MONITORINFOF_PRIMARY) != 0;

            uint dpiX = 96, dpiY = 96;
            try
            {
                if (Native.GetDpiForMonitor(hMonitor, 0 /* MDT_EFFECTIVE_DPI */, out uint dx, out uint dy) == 0)
                {
                    dpiX = dx;
                    dpiY = dy;
                }
            }
            catch
            {
                // fallback 96
            }

            int orientation = 0;
            var devMode = new Native.DEVMODEW();
            devMode.dmSize = (ushort)Marshal.SizeOf<Native.DEVMODEW>();
            if (Native.EnumDisplaySettingsW(deviceName, Native.ENUM_CURRENT_SETTINGS, ref devMode))
            {
                orientation = (int)devMode.dmDisplayOrientation * 90;
            }

            int winNum = 1;
            const string prefix = @"\\.\DISPLAY";
            if (deviceName.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
                int.TryParse(deviceName.AsSpan(prefix.Length), out int parsed))
            {
                winNum = parsed;
            }

            friendlyNames.TryGetValue(deviceName, out string? friendly);

            list.Add(new MonitorInfoDto
            {
                DeviceName = deviceName,
                WindowsNumber = winNum,
                FriendlyName = string.IsNullOrWhiteSpace(friendly) ? $"شاشة {winNum}" : friendly,
                IsPrimary = isPrimary,
                Left = mi.rcMonitor.left,
                Top = mi.rcMonitor.top,
                Right = mi.rcMonitor.right,
                Bottom = mi.rcMonitor.bottom,
                Width = mi.rcMonitor.right - mi.rcMonitor.left,
                Height = mi.rcMonitor.bottom - mi.rcMonitor.top,
                Dpi = (int)dpiX,
                Scale = Math.Round(dpiX / 96.0, 2),
                Orientation = orientation
            });

            return true;
        }

        Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, Callback, IntPtr.Zero);
        list.Sort((a, b) => a.WindowsNumber.CompareTo(b.WindowsNumber));
        return list;
    }

    private static Dictionary<string, string> GetFriendlyNamesByGdiDevice()
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            int status = Native.GetDisplayConfigBufferSizes(Native.QDC_ONLY_ACTIVE_PATHS, out uint numPaths, out uint numModes);
            if (status != 0 || numPaths == 0) return map;

            var paths = new Native.DISPLAYCONFIG_PATH_INFO[numPaths];
            var modes = new Native.DISPLAYCONFIG_MODE_INFO[numModes];
            status = Native.QueryDisplayConfig(Native.QDC_ONLY_ACTIVE_PATHS, ref numPaths, paths, ref numModes, modes, IntPtr.Zero);
            if (status != 0) return map;

            for (int i = 0; i < numPaths; i++)
            {
                var path = paths[i];

                var srcName = new Native.DISPLAYCONFIG_SOURCE_DEVICE_NAME();
                srcName.header.type = Native.DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
                srcName.header.size = (uint)Marshal.SizeOf<Native.DISPLAYCONFIG_SOURCE_DEVICE_NAME>();
                srcName.header.adapterId = path.sourceInfo.adapterId;
                srcName.header.id = path.sourceInfo.id;

                if (Native.DisplayConfigGetDeviceInfo(ref srcName) != 0) continue;

                var tgtName = new Native.DISPLAYCONFIG_TARGET_DEVICE_NAME();
                tgtName.header.type = Native.DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
                tgtName.header.size = (uint)Marshal.SizeOf<Native.DISPLAYCONFIG_TARGET_DEVICE_NAME>();
                tgtName.header.adapterId = path.targetInfo.adapterId;
                tgtName.header.id = path.targetInfo.id;

                if (Native.DisplayConfigGetDeviceInfo(ref tgtName) != 0) continue;

                string gdi = srcName.viewGdiDeviceName?.TrimEnd('\0') ?? "";
                string friendly = tgtName.monitorFriendlyDeviceName?.TrimEnd('\0') ?? "";
                if (!string.IsNullOrEmpty(gdi) && !string.IsNullOrEmpty(friendly))
                {
                    map[gdi] = friendly;
                }
            }
        }
        catch
        {
            // Ignore DisplayConfig failure on virtual environments
        }
        return map;
    }

    private sealed class MonitorInfoDto
    {
        public string DeviceName { get; set; } = "";
        public int WindowsNumber { get; set; }
        public string FriendlyName { get; set; } = "";
        public bool IsPrimary { get; set; }
        public int Left { get; set; }
        public int Top { get; set; }
        public int Right { get; set; }
        public int Bottom { get; set; }
        public int Width { get; set; }
        public int Height { get; set; }
        public int Dpi { get; set; }
        public double Scale { get; set; }
        public int Orientation { get; set; }
    }
}

internal static class Native
{
    public const uint MONITORINFOF_PRIMARY = 0x00000001;
    public const int ENUM_CURRENT_SETTINGS = -1;
    public const uint QDC_ONLY_ACTIVE_PATHS = 0x00000002;
    public const int DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME = 1;
    public const int DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2;

    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint MOUSEEVENTF_HWHEEL = 0x1000;

    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public const uint DESKTOP_READOBJECTS = 0x0001;
    public const int UOI_NAME = 2;
    public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    public const uint TOKEN_QUERY = 0x0008;
    public const int TokenElevation = 20;

    public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll")]
    public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFOEX lpmi);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool EnumDisplaySettingsW(string lpszDeviceName, int iModeNum, ref DEVMODEW lpDevMode);

    [DllImport("shcore.dll")]
    public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, [In] INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, byte[] pvInfo, int nLength, out int lpnLengthNeeded);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, ref int TokenInformation, int TokenInformationLength, out int ReturnLength);

    [DllImport("user32.dll")]
    public static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPathArrayElements, out uint numModeInfoArrayElements);

    [DllImport("user32.dll")]
    public static extern int QueryDisplayConfig(uint flags, ref uint numPathArrayElements, [Out] DISPLAYCONFIG_PATH_INFO[] pathArray, ref uint numModeInfoArrayElements, [Out] DISPLAYCONFIG_MODE_INFO[] modeInfoArray, IntPtr currentTopologyId);

    [DllImport("user32.dll")]
    public static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_SOURCE_DEVICE_NAME requestPacket);

    [DllImport("user32.dll")]
    public static extern int DisplayConfigGetDeviceInfo(ref DISPLAYCONFIG_TARGET_DEVICE_NAME requestPacket);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int left, top, right, bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODEW
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmDeviceName;
        public ushort dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
        public uint dmFields;
        public int dmPositionX, dmPositionY;
        public uint dmDisplayOrientation, dmDisplayFixedOutput;
        public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmFormName;
        public ushort dmLogPixels;
        public uint dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
        public uint dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT
    {
        public uint type;
        public InputUnion u;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct LUID { public uint LowPart; public int HighPart; }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_RATIONAL { public uint Numerator; public uint Denominator; }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_PATH_SOURCE_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_PATH_TARGET_INFO
    {
        public LUID adapterId;
        public uint id;
        public uint modeInfoIdx;
        public uint outputTechnology;
        public uint rotation;
        public uint scaling;
        public DISPLAYCONFIG_RATIONAL refreshRate;
        public uint scanLineOrdering;
        public bool targetAvailable;
        public uint statusFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_PATH_INFO
    {
        public DISPLAYCONFIG_PATH_SOURCE_INFO sourceInfo;
        public DISPLAYCONFIG_PATH_TARGET_INFO targetInfo;
        public uint flags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_MODE_INFO
    {
        public uint infoType;
        public uint id;
        public LUID adapterId;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 48)]
        public byte[] data;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct DISPLAYCONFIG_DEVICE_INFO_HEADER
    {
        public int type;
        public uint size;
        public LUID adapterId;
        public uint id;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DISPLAYCONFIG_SOURCE_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string viewGdiDeviceName;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DISPLAYCONFIG_TARGET_DEVICE_NAME
    {
        public DISPLAYCONFIG_DEVICE_INFO_HEADER header;
        public uint flags;
        public uint outputTechnology;
        public ushort edidManufactureId;
        public ushort edidProductCodeId;
        public uint connectorInstance;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string monitorFriendlyDeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string monitorDevicePath;
    }
}
