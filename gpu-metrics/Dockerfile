# glibc base on purpose - the nvidia-smi the NVIDIA container runtime
# injects won't run on Alpine/musl (see server.py).
FROM python:3.12-slim
WORKDIR /app
COPY server.py .
USER nobody
EXPOSE 3020
CMD ["python", "-u", "server.py"]
