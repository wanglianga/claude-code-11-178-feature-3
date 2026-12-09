# 双屏沟通板（题 178-3）
# 服务端仅使用 Python 标准库；前端为原生 ES Module，dist/ 由 build.py 从 src/ 生成。
FROM python:3.12-slim

WORKDIR /app

COPY build.py ./build.py
COPY lab.py ./lab.py
COPY src ./src
COPY dist ./dist

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=2s --retries=5 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2).status == 200 else 1)"

# 与附件复现入口一致的用法：python lab.py dist；容器内监听 0.0.0.0:8080
CMD ["python", "lab.py", "dist", "--host", "0.0.0.0", "--port", "8080"]
