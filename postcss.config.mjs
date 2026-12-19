import path from "node:path";

const config = {
  plugins: {
    "@tailwindcss/postcss": {},
    [path.resolve("scripts/postcss-zhixu-screen.cjs")]: {},
  },
};

export default config;
