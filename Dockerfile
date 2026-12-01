FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# The server runs TypeScript through tsx, which is a dev dependency, so the
# runtime stage needs dev dependencies as well. NODE_ENV=production makes npm
# omit them by default, which would leave the container exiting on startup with
# "Cannot find module 'tsx'". The flag is explicit so the order of the lines
# above cannot change that.
RUN npm ci --include=dev
COPY --from=build /app/dist ./dist
COPY server ./server
COPY src ./src
COPY tsconfig.json ./
EXPOSE 8080
CMD ["node", "--import", "tsx", "server/index.ts"]
