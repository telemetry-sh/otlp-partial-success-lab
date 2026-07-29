FROM golang:1.24.5-alpine AS jsonnet
RUN GOBIN=/out go install github.com/google/go-jsonnet/cmd/jsonnet@v0.22.0

FROM node:24.4.1-alpine
COPY --from=jsonnet /out/jsonnet /usr/local/bin/jsonnet
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY model ./model
COPY public ./public
COPY src ./src
ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "src/server.mjs", "serve"]
