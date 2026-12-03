import { appendFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
appendFileSync(process.env.DOCKGE_TEST_DOCKER_LOG, JSON.stringify(args) + "\n");
const workingStack = path.basename(process.cwd());

if (args[0] === "compose" && args.includes("ls")) {
    console.log(JSON.stringify([
        { Name: "dashboard-demo", Status: "running(1)" },
        { Name: "stopped", Status: "exited(1)" },
        { Name: "external", Status: "running(1)", ConfigFiles: "/unavailable/compose.yaml" },
        { Name: "external-stopped", Status: "exited(1)", ConfigFiles: process.env.DOCKGE_TEST_EXTERNAL_COMPOSE },
    ]));
} else if (args[0] === "compose" && args.includes("ps")) {
    if (workingStack === "dashboard-demo") {
        const row = {
            Service: "web", Name: "dashboard-demo-web-1", State: "running", Health: "healthy",
            Publishers: [
                { PublishedPort: 18082, TargetPort: 80, Protocol: "tcp" },
                { PublishedPort: 18082, TargetPort: 80, Protocol: "tcp" },
                { PublishedPort: 18083, TargetPort: 53, Protocol: "udp" },
                { PublishedPort: 0, TargetPort: 443, Protocol: "tcp" },
            ],
        };
        console.log(JSON.stringify(row));
        if (args.includes("--all")) {
            console.log(JSON.stringify({ Service: "old", Name: "old-1", State: "exited", Publishers: null }));
        }
    } else if (workingStack === "external-config") {
        console.log("[]");
    } else if (workingStack === "stopped") {
        console.log(JSON.stringify([{ Service: "web", Name: "stopped-web-1", State: "exited", Publishers: [] }]));
    }
} else if (args[0] === "ps" && args.includes("label=com.docker.compose.project=dashboard-demo")) {
    console.log("abcdef123456");
} else if (args[0] === "inspect" && args.includes("abcdef123456")) {
    console.log(JSON.stringify([{
        Name: "/dashboard-demo-web-1",
        Config: { Labels: { "com.docker.compose.service": "web" } },
        State: { Status: "running", Health: { Status: "healthy" } },
        NetworkSettings: { Ports: {
            "3000/tcp": [{ HostIp: "0.0.0.0", HostPort: "3004" }, { HostIp: "::", HostPort: "3004" }],
            "53/udp": [{ HostIp: "0.0.0.0", HostPort: "18083" }],
            "443/tcp": null,
        } },
    }, {
        Name: "/old-1",
        Config: { Labels: { "com.docker.compose.service": "old" } },
        State: { Status: "exited" },
        NetworkSettings: { Ports: { "80/tcp": [{ HostPort: "12345" }] } },
    }]));
} else if (args[0] === "ps" && args.includes("label=com.docker.compose.project=external")) {
    console.log("123456789abc");
} else if (args[0] === "inspect" && args.includes("123456789abc")) {
    console.log(JSON.stringify([{
        Name: "/external-web-1",
        Config: { Labels: { "com.docker.compose.service": "web" } },
        State: { Status: "running" },
        NetworkSettings: { Ports: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "18443" }] } },
    }]));
} else if (args[0] !== "ps" || !args.includes("-q")) {
    process.exitCode = 1;
}
