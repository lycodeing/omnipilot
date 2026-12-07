# vendor/yadb 说明

本目录下的 `yadb` 文件是 **YADB** —— 一个扩展 ADB 的开源 Android 设备端工具,**不是病毒,也不是本项目自研或逆向的产物**。

## 它是什么

`yadb` 是一个 **Android DEX 应用**(以 zip 归档形态分发,内含 `classes.dex` /
`AndroidManifest.xml` / `resources.arsc`)。它通过 `app_process` 在设备端运行,
作为 ADB 输入能力的补充工具。

来源:开源项目 **YADB**,作者 `ysbing`。
- 仓库:<https://github.com/ysbing/YADB>
- 本目录的 `yadb` 即该仓库构建产物(Gradle `assembleDebug` 的 APK 内
  `classes.dex` 等核心文件打包),用于设备端文本输入注入。

## 本项目为什么需要它

Android 的原生 `adb input text` 命令**对中文会静默失败**——不报错,但文本实际上
没有输入到目标控件。YADB 通过 Android 的 `InputMethod` 机制注入文本,支持
**中文 / 空格 / 混合输入**,因此本项目的 `input` 工具在设备端统一走 yadb 路径。

使用方式见 `src/device/android/input.js`:

1. 首次使用时把 `vendor/yadb` 推到设备 `/data/local/tmp/yadb` 并 `chmod 755`;
2. 清空输入框:`yadb -keyboardClear`;
3. 输入文本:`yadb -keyboard <text>`(`-keyboard` 为 YADB 官方命令行参数);
4. **回读校验**:通过 a11y 树回读目标控件文本,确认输入确实生效,失败则报错,
   绝不把「命令发出」当作「输入成功」。

## 文件形态说明

- `yadb` 是一个 **14KB 的 zip 归档**(文件头 `PK`,即 zip 格式),不是裸可执行
  文件。Android 的 DEX 字节码必须经 `app_process` / Dalvik 虚拟机执行,这是
  正常形态,**不是混淆或伪装**。
- 它以二进制形式入库(而非源码),是因为它本就是上游构建产物;上游源码与构建
  方式见上方仓库链接,可自行复核或重新构建。

## 风险声明

- 该文件来自公开开源项目,用途是设备端文本输入,功能明确、无网络外联、无后台
  驻留逻辑。
- 若对其来源或内容有疑虑,可对照上游仓库的构建产物校验,或自行用
  `unzip -l vendor/yadb` 查看内部结构(仅含 `classes.dex` 等标准 APK 文件)。
