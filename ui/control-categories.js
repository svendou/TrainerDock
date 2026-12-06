"use strict";

function controlCategory(label, zhName) {
  const text = (label + " " + zhName).toLowerCase();
  if (/health|mana|stamina|god|shield|defense|cooldown|stealth|invisible|生命|无敌|体力|法力|气力|护盾|冷却|隐身|防御|伤害判定/.test(text)) return "combat";
  if (/money|gold|cash|credit|item|ammo|reload|drop|weight|craft|exp|xp|金钱|物品|弹药|装填|换弹|掉落|掉率|负重|经验|制作|材料|葫芦/.test(text)) return "items";
  if (/multiplier|speed|jump|edit|set |rate|max |倍率|速度|跳跃|编辑|设置|暴击/.test(text)) return "stats";
  return "other";
}

function panelFilters(total, active, pinned) {
  return [
    ["all", "全部", total],
    ["active", "已开启", active || null],
    ["pinned", "★ 常用", pinned || null],
    ["combat", "生存战斗"],
    ["items", "资源物品"],
    ["stats", "数值倍率"]
  ];
}
