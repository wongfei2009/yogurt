# Third-party notices

Yogurt is MIT licensed (see [LICENSE](LICENSE)). It includes or uses third-party software under its own licences.

- Licence texts for bundled and statically linked code are in [app/resources/licenses](app/resources/licenses). Installers ship them in a `licenses` folder.
  - Fonts: Bricolage Grotesque (OFL).
  - UI: Base UI, Motion, Hugeicons, and `@animate-ui/react` (MIT + Commons Clause, not covered by Yogurt's MIT licence).
  - Speech: whisper.cpp / ggml, Silero VAD, cpp-httplib, nlohmann/json, and on a Mac CrispASR (MIT), which runs Transcribe Nano and Qwen3-ASR.
  - Telling speakers apart: sherpa-onnx (Apache-2.0) and the ONNX Runtime inside its packages (MIT).
  - Audio recorders: libopus and the `ogg` crate (BSD-3-Clause).
  - Windows and Linux: the NVIDIA CUDA runtime inside node-llama-cpp's CUDA backends, and the web2 word list.
- The app's JavaScript dependencies are listed in `LICENSES.txt`, generated at build time next to the renderer bundle (`out/renderer`) and the main-process bundle (`out/main`).

## Models

Yogurt doesn't ship any models in this repo or the installers. It downloads them from their publishers' Hugging Face pages, and each keeps its own terms:

- Gemma 4 (E2B, E4B, 26B A4B), Qwen3 1.7B and gpt-oss (20B, 120B): Apache-2.0.
- EmbeddingGemma 2 (search across meetings; only its text model, without the image and audio encoders): Apache-2.0.
- Whisper (speech to text) and Silero VAD (voice detection): MIT.
- Parakeet TDT 0.6B v3 (speech to text in the 25 languages it covers) by [NVIDIA](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3): CC BY 4.0. Yogurt downloads converted weights, the GGML q8_0 file from [ggml-org/parakeet-GGUF](https://huggingface.co/ggml-org/parakeet-GGUF), converted from NVIDIA's original and quantized to 8 bits. The credit and licence text are in [app/resources/licenses](app/resources/licenses/parakeet-tdt-0.6b-v3-CC-BY-4.0.txt).
- TitaNet Large (telling speakers apart by voice) by [NVIDIA](https://huggingface.co/nvidia/speakerverification_en_titanet_large): CC BY 4.0. Yogurt downloads converted weights, the ONNX file from the [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) project's speaker models, converted from NVIDIA's original. The credit and licence text are in [app/resources/licenses](app/resources/licenses/titanet-large-CC-BY-4.0.txt).
- Cohere Transcribe 2 Nano (speech to text in English and Japanese, a Mac only) by [Cohere Labs](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano): Apache-2.0. Yogurt downloads converted weights, the GGUF q8_0 file from [cstr/cohere-transcribe-2.0-nano-GGUF](https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF), converted for CrispASR and quantized to 8 bits.
- Qwen3-ASR 0.6B (speech to text in Cantonese, a Mac only) by the [Qwen team, Alibaba Cloud](https://huggingface.co/Qwen/Qwen3-ASR-0.6B): Apache-2.0. Yogurt downloads converted weights, the GGUF q8_0 file from [cstr/qwen3-asr-0.6b-GGUF](https://huggingface.co/cstr/qwen3-asr-0.6b-GGUF), converted for CrispASR and quantized to 8 bits. Its Cantonese is written in Hong Kong's Traditional characters with OpenCC's tables (opencc-js, listed in `LICENSES.txt`).

