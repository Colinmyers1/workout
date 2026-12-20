import { getDb } from "../db";
import { seedDatabase } from "../db/seed";

async function main() {
  const result = await seedDatabase(getDb());
  console.log(
    `PathFit seed complete: ${result.channelsSeeded} channels and ${result.videosSeeded} videos ensured (app_state id=1 ready).`
  );
}

main().catch((err) => {
  console.error(
    "PathFit seed failed:",
    err instanceof Error ? err.message : err
  );
  process.exit(1);
});
