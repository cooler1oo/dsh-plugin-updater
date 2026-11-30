const fs=require('fs');
const p='C:/Users/39681/AppData/Local/Temp/dsh-watchdog.vbs';
fs.writeFileSync(p, 'Set ws = CreateObject("WScript.Shell")\nws.Run Chr(34) & "C:\\Users\\39681\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe" & Chr(34) & " " & Chr(34) & "D:\\deepseek\\project\\\\u66f4\\u65b0\\u63d2\\u4ef6\\u66f4\\u65b0\\u64ad\\u62a5\\watchdog.mjs" & Chr(34) & ", 0, False\n');
console.log('written',fs.readFileSync(p,'utf8'));
