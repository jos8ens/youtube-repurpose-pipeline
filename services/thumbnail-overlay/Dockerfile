FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    ca-certificates \
    python3 \
    python3-pip \
    python3-venv \
  && rm -rf /var/lib/apt/lists/*

# Cairo variable TTF (OFL) for Pillow + Arabic glyphs
RUN mkdir -p /app/fonts \
  && curl -fsSL -o /app/fonts/Cairo-Bold.ttf \
  "https://raw.githubusercontent.com/google/fonts/main/ofl/cairo/Cairo%5Bslnt%2Cwght%5D.ttf"

WORKDIR /app
COPY requirements.txt render_arabic_text.py ./
RUN python3 -m venv /app/venv \
  && /app/venv/bin/pip install --no-cache-dir -r requirements.txt

COPY server.mjs ./
ENV PORT=8787
EXPOSE 8787
CMD ["node", "server.mjs"]
