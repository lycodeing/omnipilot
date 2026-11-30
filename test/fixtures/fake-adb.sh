#!/bin/sh
# 假 adb（仅测试用）：get-state 返回 device，getprop 返回 1，wm size 返回固定分辨率，
# 其余命令一律空输出 + exit 0。让 createDevice 快速"连接成功"，把崩溃点留给后续装配。
args="$*"
case "$args" in
  *get-state*) echo "device" ;;
  *getprop*boot_completed*) echo "1" ;;
  *"wm size"*) echo "Physical size: 1080x1920" ;;
esac
exit 0