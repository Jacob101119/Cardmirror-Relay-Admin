FROM python:3.12-slim
WORKDIR /srv
COPY app/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app/*.py ./
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", \
     "--limit-concurrency", "4096", "--timeout-keep-alive", "75", "--no-access-log", \
     "--timeout-graceful-shutdown", "5"]
