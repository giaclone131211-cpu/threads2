# -*- coding: utf-8 -*-
"""Chan doan loi import ONNX Runtime cho Threads Research Desk (Windows).

AN TOAN:
- Tien trinh chinh KHONG import onnxruntime/vieneu.
- Moi buoc import chay trong MOT TIEN TRINH CON rieng, co faulthandler,
  nen neu native crash (0xC0000005...) thi chi tien trinh con chet.
- Khong cai/go/sua bat ky thu gi. Chi doc va ghi bao cao.

Bao cao: research_data/tts_diagnostics/onnx-env-report.txt
"""
from __future__ import annotations

import importlib.metadata as md
import importlib.util
import os
import platform
import re
import struct
import subprocess
import sys
import time
from pathlib import Path

try:  # console Windows cu co the khong ho tro UTF-8
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "research_data" / "tts_diagnostics" / "onnx-env-report.txt"
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text("", encoding="utf-8")

HINTS: list[str] = []

NT_CODES = {
    0xC0000005: "ACCESS_VIOLATION (truy cap bo nho sai - native crash)",
    0xC000001D: "ILLEGAL_INSTRUCTION (CPU khong ho tro lenh ma DLL dung)",
    0xC0000135: "DLL_NOT_FOUND (thieu DLL phu thuoc)",
    0xC0000139: "ENTRYPOINT_NOT_FOUND (DLL sai phien ban)",
    0xC0000142: "DLL_INIT_FAILED (DLL khong khoi tao duoc)",
    0xC0000409: "FAIL_FAST / STACK_BUFFER_OVERRUN",
}


def emit(text: str = "") -> None:
    print(text, flush=True)
    with OUT.open("a", encoding="utf-8") as fh:
        fh.write(text + "\n")


def section(title: str) -> None:
    emit()
    emit(f"===== {title} =====")


def run(cmd: list[str], timeout: int = 180) -> tuple[int | None, str, str]:
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8",
            errors="replace", timeout=timeout,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired:
        return None, "", f"TIMEOUT sau {timeout}s"
    except Exception as exc:  # noqa: BLE001
        return None, "", f"{type(exc).__name__}: {exc}"


def tail(text: str, n: int = 30) -> str:
    lines = [ln for ln in text.strip().splitlines() if ln.strip()]
    return "\n".join(lines[-n:])


def hexcode(rc: int | None) -> str:
    if rc is None:
        return "None"
    code = rc & 0xFFFFFFFF
    name = NT_CODES.get(code, "")
    return f"{rc} (0x{code:08X}) {name}".strip()


# ---------------------------------------------------------------- sections
def sec_system() -> None:
    section("PYTHON / HE THONG")
    emit(f"date={time.strftime('%Y-%m-%d %H:%M:%S')}")
    emit(f"project={ROOT}")
    emit(f"python={sys.version.replace(chr(10), ' ')}")
    emit(f"executable={sys.executable}")
    emit(f"platform={platform.platform()}")
    emit(f"machine={platform.machine()}  bits={struct.calcsize('P') * 8}")
    if struct.calcsize("P") * 8 != 64:
        HINTS.append("Python la 32-bit: ONNX Runtime/VieNeu can Python 64-bit.")
    emit(f"in_venv={sys.prefix != getattr(sys, 'base_prefix', sys.prefix)}")


def sec_cpu() -> None:
    section("CPU INSTRUCTION SETS (Windows IsProcessorFeaturePresent)")
    if sys.platform != "win32":
        emit("skip: khong phai Windows")
        return
    import ctypes

    features = {
        "SSE3": 13, "SSSE3": 36, "SSE4.1": 37, "SSE4.2": 38,
        "AVX": 39, "AVX2": 40, "AVX512F": 41,
    }
    present = {}
    for name, idx in features.items():
        try:
            present[name] = bool(ctypes.windll.kernel32.IsProcessorFeaturePresent(idx))
        except Exception:  # noqa: BLE001
            present[name] = None
        emit(f"{name}={present[name]}")
    if present.get("AVX") is False:
        HINTS.append("CPU KHONG co AVX: nhieu ban onnxruntime/numpy dung san se crash khi import.")
    elif present.get("AVX2") is False:
        HINTS.append("CPU co AVX nhung KHONG co AVX2: can thu ban onnxruntime tuong thich (se de xuat sau).")


def sec_packages() -> None:
    section("GOI DA CAI (doc metadata, KHONG import)")
    found: dict[str, str] = {}
    for dist in md.distributions():
        name = (dist.metadata.get("Name") or "").strip()
        if name:
            found.setdefault(name.lower().replace("_", "-"), dist.version)
    wanted = [
        "vieneu", "onnxruntime", "onnxruntime-gpu", "onnxruntime-directml",
        "onnxruntime-openvino", "numpy", "protobuf", "coloredlogs",
        "flatbuffers", "packaging", "sympy", "huggingface-hub", "soundfile",
    ]
    for name in wanted:
        emit(f"{name}={found.get(name, 'NOT_INSTALLED')}")
    others = sorted(n for n in found if ("onnx" in n or "vieneu" in n) and n not in wanted)
    for name in others:
        emit(f"{name}={found[name]}  (khac)")
    ort_dists = sorted(n for n in found if n.startswith("onnxruntime"))
    emit(f"ONNX_RUNTIME_DISTRIBUTIONS={ort_dists}")
    if len(ort_dists) > 1:
        HINTS.append(
            f"Cai CUNG LUC nhieu goi onnxruntime {ort_dists}: chung ghi de len cung thu muc, "
            "rat hay gay crash khi import."
        )
    if not ort_dists:
        HINTS.append("Khong co goi onnxruntime nao duoc cai.")
    np_ver = found.get("numpy", "")
    if np_ver.startswith("2."):
        emit("note: numpy 2.x (can onnxruntime du moi; xem ket qua buoc import)")


def sec_pip_check() -> None:
    section("PIP CHECK (nhat quan phu thuoc)")
    rc, out, err = run([sys.executable, "-m", "pip", "check"], timeout=120)
    emit(f"exit={rc}")
    emit((out + err).strip() or "(khong co xung dot)")
    if rc not in (0, None):
        HINTS.append("pip check bao xung dot phu thuoc (xem muc PIP CHECK).")


def sec_files() -> None:
    section("FILE onnxruntime TRONG SITE-PACKAGES (khong import)")
    try:
        spec = importlib.util.find_spec("onnxruntime")
    except Exception as exc:  # noqa: BLE001
        emit(f"find_spec loi: {type(exc).__name__}: {exc}")
        return
    if spec is None or not spec.submodule_search_locations:
        emit("onnxruntime KHONG tim thay")
        return
    expected = {"onnxruntime_pybind11_state.pyd", "onnxruntime_providers_shared.dll"}
    seen: set[str] = set()
    for loc in spec.submodule_search_locations:
        emit(f"package_dir={loc}")
        capi = Path(loc) / "capi"
        if not capi.is_dir():
            emit("  THIEU thu muc capi")
            HINTS.append("Thieu thu muc onnxruntime/capi: cai dat onnxruntime bi hong.")
            continue
        for item in sorted(capi.iterdir()):
            if item.is_file():
                emit(f"  {item.name}  {item.stat().st_size} bytes")
                seen.add(item.name)
    missing = expected - seen
    if sys.platform == "win32" and missing:
        emit(f"THIEU: {sorted(missing)}")
        HINTS.append(f"Thieu file cua onnxruntime: {sorted(missing)} (cai dat hong/bi antivirus xoa).")


def file_versions(paths: list[str]) -> dict[str, str]:
    if not paths or sys.platform != "win32":
        return {}
    quoted = ",".join("'" + p.replace("'", "''") + "'" for p in paths)
    script = (
        "foreach($p in @(" + quoted + ")){ if(Test-Path -LiteralPath $p){ "
        "Write-Output ($p + '|' + (Get-Item -LiteralPath $p).VersionInfo.FileVersion) } }"
    )
    rc, out, err = run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], timeout=60
    )
    result = {}
    for line in out.splitlines():
        if "|" in line:
            path, _, ver = line.rpartition("|")
            result[path.strip()] = ver.strip()
    return result


def sec_windows_runtime() -> None:
    section("VISUAL C++ RUNTIME + DLL TRUNG TEN")
    if sys.platform != "win32":
        emit("skip: khong phai Windows")
        return
    sysdir = Path(os.environ.get("WINDIR", r"C:\Windows")) / "System32"
    names = ["msvcp140.dll", "msvcp140_1.dll", "msvcp140_2.dll", "vcruntime140.dll",
             "vcruntime140_1.dll", "concrt140.dll"]
    versions = file_versions([str(sysdir / n) for n in names])
    query_ok = bool(versions)
    for n in names:
        p = str(sysdir / n)
        if (sysdir / n).is_file():
            emit(f"{n} | {versions.get(p, 'TON TAI (khong doc duoc phien ban)')}")
        else:
            emit(f"{n} | MISSING")
    msvcp = versions.get(str(sysdir / "msvcp140.dll"))
    if not query_ok:
        emit("canh bao: khong doc duoc phien ban DLL, khong ket luan tu muc nay.")
    elif not (sysdir / "msvcp140.dll").is_file():
        HINTS.append("Khong co msvcp140.dll trong System32: thieu VC++ Redistributable x64.")
    if msvcp:
        m = re.match(r"(\d+)\.(\d+)", msvcp)
        if m and (int(m.group(1)), int(m.group(2))) < (14, 29):
            HINTS.append(f"msvcp140.dll = {msvcp} (< 14.29): VC++ Redistributable qua cu cho onnxruntime moi.")

    try:
        import winreg

        key = winreg.OpenKey(
            winreg.HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64",
            0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY,
        )
        vals = {}
        for name in ("Installed", "Version", "Major", "Minor", "Bld"):
            try:
                vals[name] = winreg.QueryValueEx(key, name)[0]
            except OSError:
                vals[name] = None
        emit(f"VCREDIST x64: {vals}")
        major, minor = vals.get("Major"), vals.get("Minor")
        if isinstance(major, int) and isinstance(minor, int) and (major, minor) < (14, 38):
            HINTS.append(
                f"VC++ Redistributable x64 = {vals.get('Version')} (< 14.38). "
                "onnxruntime tu 1.19 tro len yeu cau 14.38 tro len: nghi van so 1."
            )
    except OSError:
        emit("VCREDIST x64: registry key KHONG co")
        HINTS.append("Registry khong co VC++ Redistributable x64.")

    # DLL cung ten co the bi nap nham tu PATH / System32.
    section("onnxruntime.dll / DirectML.dll NGOAI site-packages (co the nap nham)")
    dirs = [str(sysdir)] + [d for d in os.environ.get("PATH", "").split(os.pathsep) if d]
    seen: list[str] = []
    for d in dirs:
        for dll in ("onnxruntime.dll", "DirectML.dll", "onnxruntime_providers_shared.dll"):
            p = Path(d) / dll
            try:
                if p.is_file() and str(p).lower() not in [x.lower() for x in seen]:
                    seen.append(str(p))
            except OSError:
                pass
    ver = file_versions(seen)
    for p in seen:
        emit(f"{p} | {ver.get(p, '?')}")
    if not seen:
        emit("(khong co)")
    else:
        HINTS.append(
            "Co onnxruntime.dll/DirectML.dll ngoai site-packages (System32 hoac PATH): "
            "co the xung dot voi ban trong .venv."
        )


def sec_path() -> None:
    section("PATH (loc muc lien quan)")
    pat = re.compile(r"CUDA|NVIDIA|Intel|Visual Studio|Windows Kits|Python|Anaconda|conda|onnx", re.I)
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if entry and pat.search(entry):
            emit(entry)


STAGES = [
    ("numpy", "import numpy; print('numpy', numpy.__version__)"),
    ("onnxruntime", "import onnxruntime as o; print('onnxruntime', o.__version__); "
                    "print('providers', o.get_available_providers())"),
    ("soundfile", "import soundfile as s; print('soundfile', s.__version__)"),
    ("vieneu", "import vieneu; print('vieneu', getattr(vieneu, '__version__', '?'))"),
]


def sec_isolated_imports() -> None:
    section("IMPORT TUNG BUOC TRONG TIEN TRINH CON (faulthandler bat)")
    emit("Moi buoc la mot tien trinh Python rieng; neu crash chi tien trinh con chet.")
    first_fail: str | None = None
    for name, code in STAGES:
        emit()
        emit(f"--- {name} ---")
        started = time.time()
        rc, out, err = run([sys.executable, "-X", "faulthandler", "-c", code], timeout=180)
        emit(f"exit={hexcode(rc)}  elapsed={time.time() - started:.1f}s")
        if out.strip():
            emit("stdout: " + tail(out, 10))
        if err.strip():
            emit("stderr (cuoi):")
            emit(tail(err, 30))
        if rc == 0:
            continue
        if "ModuleNotFoundError" in err:
            emit("(chua cai -> day KHONG phai crash)")
            if name in ("onnxruntime", "vieneu"):
                HINTS.append(f"Chua cai '{name}' trong .venv nay.")
            continue
        if first_fail is None:
            first_fail = name
            code_hex = (rc & 0xFFFFFFFF) if rc is not None else None
            desc = NT_CODES.get(code_hex, "") if code_hex is not None else "timeout"
            HINTS.append(f"Buoc DAU TIEN loi: import {name} -> {hexcode(rc)}. {desc}")
    if first_fail is None:
        emit()
        emit("Khong buoc import nao bi crash (module chua cai, neu co, da ghi o tren).")
        HINTS.append(
            "Khong crash khi import doc lap: loi co the nam o buoc tao engine/model hoac do tien trinh Flask "
            "(vi du nap DLL khac thu tu). Gui lai bao cao nay."
        )


def sec_summary() -> None:
    section("GOI Y TU DONG (chi la goi y, khong phai ket luan)")
    if not HINTS:
        emit("Khong co dau hieu ro rang. Gui nguyen bao cao de phan tich tiep.")
    for i, hint in enumerate(HINTS, 1):
        emit(f"{i}. {hint}")
    emit()
    emit("===== END =====")


def main() -> int:
    emit("===== THREADS DESK / ONNX DIAGNOSTIC v3 =====")
    for step in (sec_system, sec_cpu, sec_packages, sec_pip_check, sec_files,
                 sec_windows_runtime, sec_path, sec_isolated_imports, sec_summary):
        try:
            step()
        except Exception as exc:  # noqa: BLE001
            emit(f"[LOI trong {step.__name__}] {type(exc).__name__}: {exc}")
    emit(f"\nBao cao: {OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
