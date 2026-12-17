# Records the call audio: Windows "loopback" capture of EVERY active playback
# device (speakers, wired / USB headphones, Bluetooth headsets including their
# "Hands-Free" call device), mixed together. Chromium's own loopback only hears
# the default playback device, so call audio sent to a headset was missed.
#
# Playback devices are re-checked every 2 s, so a headset plugged in or
# connected mid-call is picked up, and one that is removed is dropped.
#
# stdout: raw 16 kHz mono float32 little-endian PCM, continuous (silence when
#         nothing plays), in ~100 ms chunks, about 200 ms behind real time.
# stderr: JSON lines, {"devices":["Speakers (Realtek(R) Audio)", ...]} when
#         the set of devices changes, {"error":"..."} on failures.
# Exits when stdin closes (the app quit or stopped recording).
# Keep this file ASCII-only: Windows PowerShell reads BOM-less files as ANSI.

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace CallAssistant {

  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumeratorCom {}

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    void EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
  }

  [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection {
    void GetCount(out uint count);
    void Item(uint index, out IMMDevice device);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    void Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    void OpenPropertyStore(int access, out IPropertyStore store);
    void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    void GetState(out int state);
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PropertyKey { public Guid fmtid; public int pid; }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    void GetCount(out uint count);
    void GetAt(uint index, out PropertyKey key);
    void GetValue(ref PropertyKey key, IntPtr propVariant);
  }

  [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioClient {
    void Initialize(int shareMode, int streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
    void GetBufferSize(out uint frames);
    void GetStreamLatency(out long latency);
    void GetCurrentPadding(out uint frames);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    void GetMixFormat(out IntPtr format);
    void GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    void Start();
    void Stop();
    void Reset();
    void SetEventHandle(IntPtr handle);
    void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
  }

  [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioCaptureClient {
    void GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    void ReleaseBuffer(uint frames);
    void GetNextPacketSize(out uint frames);
  }

  class Endpoint {
    public string Id;
    public string Name;
    public IAudioClient Client;
    public IAudioCaptureClient Capture;
    public int Channels;
    public int BlockAlign;
    public int Kind; // 0 float32, 1 int16, 2 int32, 3 int24
    public double Ratio; // device rate / 16000
    public double Phase;
    public double Sum;
    public int Count;
    public List<float> Queue = new List<float>();
    public bool Primed;
  }

  public static class SystemAudio {
    const int OutRate = 16000;
    const int Prime = OutRate / 5;     // 200 ms jitter buffer per device
    const int MaxQueue = OutRate / 2;  // trim a device back if it gets 500 ms ahead
    const int Chunk = OutRate / 10;    // emit ~100 ms at a time

    static Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2");
    static Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
    static Guid FloatSubtype = new Guid("00000003-0000-0010-8000-00AA00389B71");
    static Guid PcmSubtype = new Guid("00000001-0000-0010-8000-00AA00389B71");

    [DllImport("ole32.dll")] static extern int PropVariantClear(IntPtr pv);

    static readonly Dictionary<string, Endpoint> endpoints = new Dictionary<string, Endpoint>();
    static readonly HashSet<string> failed = new HashSet<string>();
    static Stream stdout;

    public static void Run() {
      Thread watchdog = new Thread(delegate () {
        try {
          Stream stdin = Console.OpenStandardInput();
          byte[] b = new byte[64];
          while (stdin.Read(b, 0, b.Length) > 0) {}
        } catch {}
        Environment.Exit(0);
      });
      watchdog.IsBackground = true;
      watchdog.Start();

      // WASAPI wants a free-threaded (MTA) COM apartment.
      Thread worker = new Thread(Loop);
      worker.SetApartmentState(ApartmentState.MTA);
      worker.Start();
      worker.Join();
    }

    static void Log(string json) {
      try { Console.Error.WriteLine(json); Console.Error.Flush(); } catch {}
    }

    static string Quote(string s) {
      StringBuilder sb = new StringBuilder("\"");
      foreach (char c in s ?? "") {
        if (c == '"' || c == '\\') sb.Append('\\').Append(c);
        else if (c < ' ') sb.Append(' ');
        else sb.Append(c);
      }
      return sb.Append('"').ToString();
    }

    static void Loop() {
      stdout = Console.OpenStandardOutput();
      IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
      Stopwatch clock = Stopwatch.StartNew();
      long nextRefresh = 0;
      long emitted = 0;
      while (true) {
        if (clock.ElapsedMilliseconds >= nextRefresh) {
          Refresh(enumerator);
          nextRefresh = clock.ElapsedMilliseconds + 2000;
        }
        List<string> dead = new List<string>();
        foreach (Endpoint ep in endpoints.Values) {
          try { Drain(ep); } catch { dead.Add(ep.Id); }
        }
        if (dead.Count > 0) {
          foreach (string id in dead) Remove(id);
          ReportDevices();
        }
        long target = clock.ElapsedMilliseconds * OutRate / 1000;
        int n = (int)(target - emitted);
        if (n >= Chunk) {
          Emit(n);
          emitted += n;
        }
        Thread.Sleep(10);
      }
    }

    static void Refresh(IMMDeviceEnumerator enumerator) {
      IMMDeviceCollection collection;
      enumerator.EnumAudioEndpoints(0 /* eRender */, 1 /* DEVICE_STATE_ACTIVE */, out collection);
      uint count;
      collection.GetCount(out count);
      HashSet<string> present = new HashSet<string>();
      bool changed = false;
      for (uint i = 0; i < count; i++) {
        IMMDevice device;
        collection.Item(i, out device);
        string id;
        device.GetId(out id);
        present.Add(id);
        if (endpoints.ContainsKey(id) || failed.Contains(id)) continue;
        try {
          endpoints[id] = Open(device, id);
          changed = true;
        } catch (Exception e) {
          failed.Add(id); // don't retry every 2 s; retried if the device comes back
          Log("{\"error\":" + Quote("Could not record " + FriendlyName(device) + ": " + e.Message) + "}");
        }
      }
      foreach (string id in new List<string>(endpoints.Keys)) {
        if (!present.Contains(id)) { Remove(id); changed = true; }
      }
      failed.IntersectWith(present);
      Marshal.ReleaseComObject(collection);
      if (changed) ReportDevices();
    }

    static string FriendlyName(IMMDevice device) {
      IntPtr pv = Marshal.AllocCoTaskMem(32);
      try {
        for (int i = 0; i < 32; i++) Marshal.WriteByte(pv, i, 0);
        IPropertyStore store;
        device.OpenPropertyStore(0 /* STGM_READ */, out store);
        PropertyKey key = new PropertyKey();
        key.fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0");
        key.pid = 14;
        store.GetValue(ref key, pv);
        string name = Marshal.ReadInt16(pv) == 31 /* VT_LPWSTR */ ? Marshal.PtrToStringUni(Marshal.ReadIntPtr(pv, 8)) : null;
        PropVariantClear(pv);
        Marshal.ReleaseComObject(store);
        return name ?? "playback device";
      } catch {
        return "playback device";
      } finally {
        Marshal.FreeCoTaskMem(pv);
      }
    }

    static Endpoint Open(IMMDevice device, string id) {
      Endpoint ep = new Endpoint();
      ep.Id = id;
      ep.Name = FriendlyName(device);
      object o;
      device.Activate(ref IID_IAudioClient, 23 /* CLSCTX_ALL */, IntPtr.Zero, out o);
      ep.Client = (IAudioClient)o;
      IntPtr fmt;
      ep.Client.GetMixFormat(out fmt);
      try {
        int tag = (ushort)Marshal.ReadInt16(fmt, 0);
        ep.Channels = Marshal.ReadInt16(fmt, 2);
        int rate = Marshal.ReadInt32(fmt, 4);
        ep.BlockAlign = Marshal.ReadInt16(fmt, 12);
        int bits = Marshal.ReadInt16(fmt, 14);
        bool isFloat = tag == 3;
        bool isPcm = tag == 1;
        if (tag == 0xFFFE) {
          byte[] g = new byte[16];
          Marshal.Copy(new IntPtr(fmt.ToInt64() + 24), g, 0, 16);
          Guid sub = new Guid(g);
          isFloat = sub == FloatSubtype;
          isPcm = sub == PcmSubtype;
        }
        if (isFloat && bits == 32) ep.Kind = 0;
        else if (isPcm && bits == 16) ep.Kind = 1;
        else if (isPcm && bits == 32) ep.Kind = 2;
        else if (isPcm && bits == 24) ep.Kind = 3;
        else throw new Exception("unsupported audio format (tag " + tag + ", " + bits + " bit)");
        ep.Ratio = rate / (double)OutRate;
        // Shared mode + LOOPBACK flag = record what this device plays. 200 ms buffer.
        ep.Client.Initialize(0, 0x00020000, 2000000, 0, fmt, IntPtr.Zero);
      } finally {
        Marshal.FreeCoTaskMem(fmt);
      }
      ep.Client.GetService(ref IID_IAudioCaptureClient, out o);
      ep.Capture = (IAudioCaptureClient)o;
      ep.Client.Start();
      return ep;
    }

    static void Remove(string id) {
      Endpoint ep;
      if (!endpoints.TryGetValue(id, out ep)) return;
      endpoints.Remove(id);
      try { ep.Client.Stop(); } catch {}
      try { Marshal.ReleaseComObject(ep.Capture); } catch {}
      try { Marshal.ReleaseComObject(ep.Client); } catch {}
    }

    static void ReportDevices() {
      StringBuilder sb = new StringBuilder("{\"devices\":[");
      bool first = true;
      foreach (Endpoint ep in endpoints.Values) {
        if (!first) sb.Append(',');
        sb.Append(Quote(ep.Name));
        first = false;
      }
      Log(sb.Append("]}").ToString());
    }

    // Read everything the device has captured, downmix to mono, resample to 16 kHz.
    static void Drain(Endpoint ep) {
      uint packet;
      ep.Capture.GetNextPacketSize(out packet);
      while (packet > 0) {
        IntPtr data;
        uint frames, flags;
        ulong devicePos, qpcPos;
        ep.Capture.GetBuffer(out data, out frames, out flags, out devicePos, out qpcPos);
        int f = (int)frames;
        bool silent = (flags & 2) != 0; // AUDCLNT_BUFFERFLAGS_SILENT
        byte[] raw = null;
        if (!silent && f > 0) {
          raw = new byte[f * ep.BlockAlign];
          Marshal.Copy(data, raw, 0, raw.Length);
        }
        ep.Capture.ReleaseBuffer(frames);
        int bytesPerSample = ep.Kind == 1 ? 2 : ep.Kind == 3 ? 3 : 4;
        for (int i = 0; i < f; i++) {
          double v = 0;
          if (raw != null) {
            for (int c = 0; c < ep.Channels; c++) {
              int o = i * ep.BlockAlign + c * bytesPerSample;
              switch (ep.Kind) {
                case 0: v += BitConverter.ToSingle(raw, o); break;
                case 1: v += BitConverter.ToInt16(raw, o) / 32768.0; break;
                case 2: v += BitConverter.ToInt32(raw, o) / 2147483648.0; break;
                default: v += ((raw[o] << 8 | raw[o + 1] << 16 | raw[o + 2] << 24) >> 8) / 8388608.0; break;
              }
            }
            v /= ep.Channels;
          }
          // Average the input samples that fall into each output sample
          // (a box low-pass filter) so downsampling doesn't alias.
          ep.Sum += v;
          ep.Count++;
          ep.Phase += 1;
          if (ep.Phase >= ep.Ratio) {
            ep.Queue.Add((float)(ep.Sum / ep.Count));
            ep.Sum = 0;
            ep.Count = 0;
            ep.Phase -= ep.Ratio;
          }
        }
        ep.Capture.GetNextPacketSize(out packet);
      }
    }

    // Mix n output samples from all devices and write them to stdout. A device
    // that delivers nothing (Windows sends no loopback data while it is quiet)
    // contributes silence, so the output keeps a steady 16 kHz clock.
    static void Emit(int n) {
      float[] mix = new float[n];
      foreach (Endpoint ep in endpoints.Values) {
        if (ep.Queue.Count == 0) { ep.Primed = false; continue; }
        if (!ep.Primed) {
          if (ep.Queue.Count < Prime) continue;
          ep.Primed = true;
        }
        if (ep.Queue.Count > MaxQueue + n) ep.Queue.RemoveRange(0, ep.Queue.Count - MaxQueue - n);
        int take = Math.Min(n, ep.Queue.Count);
        for (int i = 0; i < take; i++) mix[i] += ep.Queue[i];
        ep.Queue.RemoveRange(0, take);
      }
      byte[] bytes = new byte[n * 4];
      for (int i = 0; i < n; i++) {
        if (mix[i] > 1f) mix[i] = 1f; else if (mix[i] < -1f) mix[i] = -1f;
      }
      Buffer.BlockCopy(mix, 0, bytes, 0, bytes.Length);
      try {
        stdout.Write(bytes, 0, bytes.Length);
        stdout.Flush();
      } catch {
        Environment.Exit(0); // the app is gone
      }
    }
  }
}
'@

[CallAssistant.SystemAudio]::Run()
