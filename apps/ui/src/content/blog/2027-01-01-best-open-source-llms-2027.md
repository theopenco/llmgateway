---
id: "blog-best-open-source-llms-2027"
slug: "best-open-source-llms-2027"
date: "2027-01-01"
title: "Best Open-Source LLMs and Open-Weight Models in 2027"
summary: "Compare the best open-source LLMs and open weights by license, training access and download size."
categories: ["Guides", "Engineering"]
faqs:
  - question: "Which open-source LLM should I start with if I need to inspect tool calls?"
    answer: "Start with Ai2's Olmo 3 7B Instruct. Ai2 publishes intermediate checkpoints, so you can compare how different stages of training handled the same tool description and question."
  - question: "Why is Qwen4-35B-A3B so much larger than SmolLM3-3B?"
    answer: "SmolLM3 has about 3 billion parameters in total. Qwen4 activates about 3 billion per token and stores many more. Their published weight indexes list 6.15 GB and 113.65 GB respectively. Neither number measures peak memory during inference."
  - question: "Can I run gpt-oss-20b with 16 GB of memory?"
    answer: "OpenAI says its MXFP4 release can run in 16 GB. Check that your runtime supports that format and Harmony, then measure memory with your longest prompt and the number of simultaneous chats you expect."
  - question: "Does Apache 2.0 on the weights make the whole model open source?"
    answer: "The license covers the material released under it. The Open Source Initiative also looks for the code used to train and run the model and enough information about the training data to build a substantially equivalent system."
image:
  src: "/blog/best-open-source-llms-2027.png"
  alt: "A blue processor connected to a network of small nodes."
  width: 1200
  height: 630
---

If your offline app has 10 GB to spare for model weights, start with **SmolLM3-3B**. Its weights take up 6.15 GB. The “3B” in **Qwen4-35B-A3B** counts the parameters active per token. Download the whole checkpoint and the weights alone take up 113.65 GB.

If you want to understand how a model learned to call tools, the best open-source LLMs let you compare earlier versions side by side. Our pick for that job is **Olmo 3 7B Instruct**.

If the weights won't fit on your machine, check the [live models page](https://llmgateway.io/models) for a hosted option. We build **LLM Gateway** to route API requests to providers. It doesn't load weights on your device.

## How we picked the best open-source LLMs for 2027

We checked each lab's model card, license and published files on January 1, 2027. We chose releases for specific tasks, independent of which models appear in our API. We didn't run performance benchmarks. For research, we looked for training code and intermediate checkpoints. For deployment, we looked at the size of the weights and the inputs each model can handle.

| Your task                       | Release                                                                 |                                                                                              Weights |
| ------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------: |
| Label short messages offline    | [SmolLM3-3B](https://huggingface.co/HuggingFaceTB/SmolLM3-3B)           |    [6.15 GB](https://huggingface.co/HuggingFaceTB/SmolLM3-3B/blob/main/model.safetensors.index.json) |
| Trace a change in tool use      | [Olmo 3 7B Instruct](https://huggingface.co/allenai/Olmo-3-7B-Instruct) | [14.60 GB](https://huggingface.co/allenai/Olmo-3-7B-Instruct/blob/main/model.safetensors.index.json) |
| Run a local reasoning assistant | [gpt-oss-20b](https://huggingface.co/openai/gpt-oss-20b)                |         [13.76 GB](https://huggingface.co/openai/gpt-oss-20b/blob/main/model.safetensors.index.json) |
| Read screenshots alongside text | [Qwen3.8-27B](https://huggingface.co/Qwen/Qwen3.8-27B)                  |           [55.56 GB](https://huggingface.co/Qwen/Qwen3.8-27B/blob/main/model.safetensors.index.json) |
| Work across a long file history | [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B)              |        [113.65 GB](https://huggingface.co/Qwen/Qwen4-35B-A3B/blob/main/model.safetensors.index.json) |

Each size links to the publisher's weight index. Divide [the `metadata.total_size` field](https://huggingface.co/docs/transformers/main/en/models) by one billion for decimal GB. This measures stored weights. The memory you need to run them also depends on the runtime and the [cache of earlier tokens](https://huggingface.co/docs/transformers/main/en/kv_cache).

## How much of the training can you inspect?

The [Open Source Initiative's definition](https://opensource.org/ai/open-source-ai-definition) asks whether you can use, study, modify and share the system for any purpose. You need the parameters and the code used to train and run it. You also need enough information about the training data to build a substantially equivalent system. [OSI evaluates licenses](https://opensource.org/ai/faq) but doesn't certify individual models.

**Olmo 3 7B Instruct.** [Ai2 publishes the stages of training](https://allenai.org/olmo) from the base model through instruction tuning and reinforcement learning. Suppose the model calls a tool when you only ask what the tool does. Give successive checkpoints the same tool description and question to narrow down when that behavior appeared.

**SmolLM3-3B.** [Hugging Face](https://huggingface.co/HuggingFaceTB/SmolLM3-3B) links to the pretraining data mix, training code and intermediate checkpoints. The card lists some later training data as forthcoming. For a short labeling job, try its `/no_think` setting before budgeting for longer replies.

## Open-weight picks for reasoning and vision

We treat the next three releases as open weights. You can download and run them, but we haven't verified that the publishers provide everything needed to reproduce training.

**OpenAI's gpt-oss-20b** has more parameters than Olmo 3 7B, yet its published weights take up less space. OpenAI compresses the expert weights using MXFP4 and [says this release can run in 16 GB](https://openai.com/index/introducing-gpt-oss/). Check memory again with a long conversation and a second user. A single short reply won't tell you whether both chats fit.

For a support ticket with a screenshot, we'd start with **Qwen3.8-27B**. It accepts images and [handles 262,144 tokens by default](https://huggingface.co/Qwen/Qwen3.8-27B). Reaching a million requires changing how the model handles token positions.

If you routinely need that much context, **Qwen4-35B-A3B** [supports a million tokens natively](https://huggingface.co/Qwen/Qwen4-35B-A3B). Alongside the 35 billion parameters in its name, Qwen lists another 20 billion for looking up token sequences and 2 billion for predicting multiple tokens at once. The weights take more than twice the space of Qwen3.8-27B's. Try sending only the relevant pages before switching.

## Can you ship the weights with your app?

All five picks use Apache 2.0 for the weights. The SmolLM3 and Olmo cards list that license. Ai2 also describes research and education as Olmo's intended uses. [OpenAI](https://huggingface.co/openai/gpt-oss-20b/blob/main/LICENSE), [Qwen3.8](https://huggingface.co/Qwen/Qwen3.8-27B/blob/main/LICENSE) and [Qwen4](https://huggingface.co/Qwen/Qwen4-35B-A3B/blob/main/LICENSE) include license files.

If you redistribute the weights, [section 4](https://opensource.org/license/apache-2-0) requires you to include the license, mark changed files and preserve applicable notices. Check the terms for any datasets you plan to reuse separately.

[Meta's Llama 3.2 3B Instruct](https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct) is an example of restricted open weights. Its [Community License](https://dev.meta.ai/llama/llama3_2/license) incorporates an acceptable use policy and requires prominent “Built with Llama” attribution when you distribute an app containing the model. If you require an OSI-approved license for the weights, choose SmolLM3 over Llama 3.2.

## Try two versions of the same ticket

Ask for the assigned loading bay. Tell the model to return the bay number or “unknown” if nobody has assigned one.

| Ticket                                   | Expected answer |
| ---------------------------------------- | --------------- |
| Requested bay: 4. Assigned bay: 9.       | 9               |
| Requested bay: 4. Assigned bay: pending. | unknown         |

A model that returns 4 on the second ticket would send a driver to the wrong door. If your app reads screenshots, repeat the check with the same fields in an image. Start with the smallest release that handles your input and keep it if it passes your real cases within your memory budget.

[Self-hosting a gateway](/blog/open-source-openrouter-alternatives-2027) gives you control over routing. You still need a runtime to serve the weights. To compare a hosted option, [price the same workload with and without cache hits](/blog/cheapest-deepseek-v3-2-providers-2027).

---

- **[Sign up for LLM Gateway](https://llmgateway.io/signup)**
- [Connect your public OpenAI-compatible endpoint on Enterprise](https://docs.llmgateway.io/features/custom-providers)
- [See what self-hosting LLM Gateway involves](/blog/how-to-self-host-llm-gateway)
