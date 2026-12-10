# -*- coding: utf-8 -*-
"""
提权运行 find_all_keys.py 的包装器：
Windows 的 Start-Process -Verb RunAs 不能重定向输出，
所以由本脚本自己把 stdout/stderr 写入日志文件，供主程序读取。
用法: python run_keys_admin.py <find_all_keys.py 的绝对路径> <日志文件路径>
"""
import os
import sys
import runpy

if len(sys.argv) < 3:
    print('usage: run_keys_admin.py <find_all_keys.py> <log_file>')
    sys.exit(2)

target = sys.argv[1]
log_file = os.path.abspath(sys.argv[2])  # 先转绝对路径，后面会 chdir
extra_args = sys.argv[3:]  # 透传给目标脚本的额外参数
os.makedirs(os.path.dirname(log_file), exist_ok=True)

# 关键：find_all_keys.py 通过 `from config import load_config` 加载同目录模块，
# 必须把目标脚本所在目录加入模块搜索路径，并切换工作目录到那里
target_dir = os.path.dirname(os.path.abspath(target))
sys.path.insert(0, target_dir)
os.chdir(target_dir)

with open(log_file, 'w', encoding='utf-8', buffering=1) as log:
    sys.stdout = log
    sys.stderr = log
    code = 0
    try:
        sys.argv = [target] + extra_args
        runpy.run_path(target, run_name='__main__')
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 0
    except Exception as e:
        print('[FATAL] %r' % e)
        code = 1
    finally:
        try:
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
# 把退出码写进日志最后一行，主程序无需读取进程退出码也能判断
with open(log_file, 'a', encoding='utf-8') as log:
    log.write('\n[EXIT_CODE=%d]\n' % code)
sys.exit(code)
