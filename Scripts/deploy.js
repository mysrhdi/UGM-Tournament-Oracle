import hre from "hardhat";

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  console.log("Deploying TournamentHighScore dengan akun Oracle:", deployer.address);

  const nowTimestamp = Math.floor(Date.now() / 1000);
  const initialDuration = 300;

  const Tournament = await hre.ethers.getContractFactory("TournamentHighScore");
  const tournament = await Tournament.deploy(deployer.address, nowTimestamp, initialDuration);

  await tournament.waitForDeployment();
  const address = await tournament.getAddress();

  console.log("\n=== DEPLOY BERHASIL ===");
  console.log("Contract Address:", address);
  console.log(`npx hardhat verify --network sepolia ${address} "${deployer.address}" ${nowTimestamp} ${initialDuration}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});