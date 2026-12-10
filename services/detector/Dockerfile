# Hugging Face Space (Docker SDK) — 포트 7860
FROM python:3.11-slim

RUN useradd -m -u 1000 user
WORKDIR /home/user/app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# 모델은 이미지 빌드 시점에 내려받는다 (레포에 바이너리를 넣지 않음)
ARG MODEL_REPO=ogkalu/comic-text-and-bubble-detector
ARG MODEL_FILE=detector.onnx
ADD --chown=user https://huggingface.co/${MODEL_REPO}/resolve/main/${MODEL_FILE} models/detector.onnx

COPY --chown=user app ./app
USER user
ENV MODEL_PATH=/home/user/app/models/detector.onnx \
    ORT_THREADS=2 \
    PYTHONUNBUFFERED=1
EXPOSE 7860
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "7860", "--proxy-headers"]
