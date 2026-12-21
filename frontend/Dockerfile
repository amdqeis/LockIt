FROM node:22-alpine3.22 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG NEXT_PUBLIC_BACKEND_URL=""
ENV NEXT_TELEMETRY_DISABLED=1 INTERNAL_BACKEND_URL=http://backend:3000 NEXT_PUBLIC_BACKEND_URL=${NEXT_PUBLIC_BACKEND_URL}
RUN npm run build

FROM node:22-alpine3.22 AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 INTERNAL_BACKEND_URL=http://backend:3000
COPY --from=build /app ./
EXPOSE 3000
CMD ["npm", "run", "start"]
