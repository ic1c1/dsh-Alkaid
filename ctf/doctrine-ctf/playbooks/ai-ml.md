# ai-ml · 打法

## 判定与第一步
题面涉及模型/提示/数据集/推理服务 → AI 类。**先判它是"打系统"还是"打模型"。**

## 两类
**A. 打系统（多数）**：本质是 web —— 找接口、找越权、找上传。额外面：
- 提示注入：输入里塞指令，看是否越权调用工具/泄露 system prompt。
- 文件解析：上传的模型/图片/音频走什么解析器（pickle 反序列化、图片库 RCE）。
- 推理缓存/日志：是否把 prompt 与结果落盘可读。

**B. 打模型**：
- 对抗样本：扰动像素使分类翻转（本地有模型权重才能做）。
- 后门/投毒：训练集里找触发词。
- 权重泄露：`state_dict` 里 grep flag（分类标签/embedding 常有）。

## 常见落点
```python
import torch; d = torch.load('model.pt', map_location='cpu')
# flag 常藏在 label 映射、tokenizer、config、embedding 附近
```

## 陷阱
- 只当普通 web 打，忽略"模型文件本身是数据"。
- 在无 GPU/无权重的情况下硬做对抗样本。
- 忽略 tokenizer 与 config 里的自定义字段。

## 收尾证据
接口请求包 + 模型文件内命中的字节偏移与上下文 + flag 逐字。
