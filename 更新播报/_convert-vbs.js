const fs=require('fs');
const src='D:/deepseek/project/更新插件/更新播报/watchdog.vbs';
const dst='D:/deepseek/project/更新插件/更新播报/watchdog.vbs';
let c=fs.readFileSync(src,'utf8').replace(/^\uFEFF/,'');
fs.writeFileSync(dst, '\uFEFF'+c, 'utf16le');
console.log('converted',fs.statSync(dst).size);
