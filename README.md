# 家庭 TVBox

在电视和手机的 TVBox 配置地址填入 [config.json](https://cordius.github.io/home-tvbox/config.json)。

config.json 保留原点播配置，并引用同目录的 [live.txt](https://cordius.github.io/home-tvbox/live.txt)。
换频道线路时直接更新 live.txt，设备上的配置网址保持固定。

## 线路检测

每天北京时间 08:17 检查各频道主线路和首条备用，以及点播上游是否变化。
在 [TVBox 线路检测](https://github.com/Cordius/home-tvbox/actions/workflows/tvbox-health.yml) 里查看报告或手动运行。
检测只生成报告。换台和换线时编辑 live.txt。
