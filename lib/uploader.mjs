// 백그라운드 업로드와 자동 백업 일정.
//
// 자동 백업은 턴마다 하지 않는다. 턴마다 커밋하면 GitHub 이 자동화 남용으로 볼 수 있고, 큰 세션은 훅 시간 안에 올릴 수도 없다.
//   1. Stop 훅은 바뀐 세션을 대기열(queue/<세션 ID>.json)에 적기만 한다 (네트워크 없음).
//      저장소마다 마지막 자동 백업에서 정한 간격(config.json 의 interval, 기본 60분)이 지났을 때만 업로드 프로세스
//      (`tensei upload --worker`)를 따로 띄우고 바로 끝난다. 업로드 프로세스는 대기열의 세션을 모두 커밋 하나로 올린다.
//      그래서 자동 커밋은 이 PC에서 저장소마다 간격당 하나를 넘지 않는다. interval 0 이면 자동으로는 올리지 않는다.
//   2. SessionEnd 훅(세션을 끝낼 때)도 같은 간격을 지킨다. 간격이 찼으면 바로 올리고, 아니면 간격이 차는 시각에 올리도록
//      예약 프로세스(`tensei upload --worker --when-due`, 이 PC에 하나)를 띄워 둔다. Claude Code 를 닫아도 PC가 켜져 있으면
//      그 시각에 마지막 몇 턴까지 올라간다 (꺼지면 다음에 Claude Code 를 켤 때). 세션을 몇 번 끝내도 자동 커밋은 간격당 하나다.
//   3. 직접 올리기(`tensei upload`, 대시보드의 '지금 올리기')는 간격과 상관없이 바로 올린다 (uploadNow).
//   4. 안전장치: 커밋과 커밋 사이는 저장소마다 최소 1분 (그 사이 들어온 요청은 다음 커밋에 함께 들어간다).
//      요청 한도(403/429)에 걸리면 저장소가 알려 준 시간만큼 이 PC의 업로드를 모두 쉰다.
//   5. 업로드 프로세스는 한 번에 하나만 돈다 (locks/worker.lock). 대기열 항목은 이름을 바꿔(…taken-<pid>) 가져가므로,
//      그 사이 훅이 같은 세션을 다시 적어도 사라지지 않는다. 조각마다 진행 상황을 적어, 끊겨도 다음에 이어서 올린다.
//      업로드 프로세스가 죽으면(작업 관리자, 오류, 절전) 다음 턴의 훅이 알아보고 이어서 올린다 (간격과 상관없이).
//   6. 결과는 세션마다 진행 상황 파일의 last 에, 오류는 logs/upload.log 에 남긴다. 훅은 last 를 한 번만 알린다.
//
// 알림은 사실만 말한다: 다 올라간 것만 "올렸습니다", 아직이면 "올리는 중".
//
// 코드는 기능마다 lib/upload/ 아래 파일로 나뉘어 있고, 이 파일은 바깥(CLI·대시보드·MCP·테스트)에 보이는 이름만 다시 내보낸다.

export { loadSchedule, scheduleInfo, clockLabel, setIntervalMinutes } from "./upload/schedule.mjs";
export { enqueue, pendingEntries, workerAlive, spawnWorker, queueLocalSessions } from "./upload/queue.mjs";
export { runWorker, runDeferred, spawnDeferred, startAutoBackup } from "./upload/worker.mjs";
export { hookStop, hookSessionEnd, resumePending } from "./upload/hooks.mjs";
export { uploadNow, uploadCurrent, latestTranscript, uploadMessage, findTranscript, sessionStatus, largeSessions, setExcluded } from "./upload/manual.mjs";
export { syncSettings, changeStore } from "./upload/settings.mjs";
