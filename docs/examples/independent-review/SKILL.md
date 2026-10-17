---
name: independent-review
description: 审阅用户提供的文本时，使用附带清单检查事实、边界和表达，给出简短审阅结果。
---

当用户要求审阅文本时：

1. 使用 skill_resource 工具，传入 name="independent-review"、path="references/checklist.md"，读取审阅清单。
2. 根据清单审阅用户提供的文本，不操作工作区文件。
3. 给出简短结论，并在结尾注明“SKILL-LIBRARY-OK”，用于确认技能已加载。
