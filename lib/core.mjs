// Tensei sync 핵심 로직. Node 기본 모듈만 쓴다.
//
// 저장소 안의 구조 (GitHub / GitLab 저장소, 또는 폴더):
//   tensei-key.json                                           ← 키 표식: 지금 키의 ID, 파일이 있는 위치(root), 키 확인용 암호문
//   <root>/machines/<machine>/index.json(.enc)                ← 그 PC의 세션 목록 (목록 보기는 이 파일 하나만 읽는다)
//   <root>/machines/<machine>/sessions/<id>/p0000.br(.enc)    ← 다 찬 조각 16개(원문 4MB)를 한 파일로 묶어 brotli 로 압축한 것
//   <root>/machines/<machine>/sessions/<id>/0048.br(.enc)     ← 아직 묶음이 차지 않은 끝부분 조각 (원문 256KB 하나씩)
//                                                                (0.4 까지 올린 세션은 묶음 없이 모두 0000.br, 0.1·0.2 초기는 0000.part(.enc). 아래 '조각 형식')
//   <root>/batons/<id>.json(.enc)                             ← 지금 이 세션을 이어가는 PC
//                                                                (root "" 에서는 0.1 PC용 평문 자리표시 batons/<id>.json 도 둔다. 아래 '바통' 참고)
//   <root>/deleted.json(.enc)                                 ← 저장소에서 지운 세션·PC 기록 (자동 백업이 되살리지 않게. 아래 '지우기')
//   <root>/renamed.json(.enc)                                 ← 이름을 바꾼 PC 기록 (그 PC가 다음 실행 때 새 이름으로 바꾼다. 아래 'PC 이름 바꾸기')
//   <root>/machines/<machine>/settings.json(.enc)             ← 그 PC의 자동 백업 간격 (아래 'PC마다의 백업 설정')
//
// root 는 처음엔 "" (저장소 맨 위, 0.1 과 같은 위치)이고, 키를 바꾸면(tensei rekey) "k/<키 ID>" 로 옮긴다.
// 새 위치에 새 키로 모두 써 둔 뒤 표식 한 파일만 바꿔서, 도중에 끊겨도 예전 키와 예전 파일이 그대로 남는다.
//
// 대화 기록은 끝에 줄이 붙기만 하므로, 백업할 때마다 바뀐 마지막 조각만 다시 올린다.
// Git 저장소가 백업마다 대화 전체를 이력으로 쌓아 불어나는 것을 막기 위해서다.
// GitHub·GitLab 에는 한 번의 백업(여러 세션의 조각 + 인덱스 + 바통)을 커밋 하나로 올린다.
// 자동 백업은 턴마다가 아니라 정한 간격(기본 1시간)마다 한 번이다 (아래 '자동 백업 간격', lib/uploader.mjs).
//
// 큰 세션은 올리는 데 오래 걸린다. 그래서 (lib/uploader.mjs)
//   - 훅은 백그라운드 업로드 프로세스에 넘기고 바로 끝난다.
//   - 조각이 올라갈 때마다 진행 상황을 로컬에 적어, 끊겨도 다음에 이어서 올린다.
//   - 인덱스(세션 목록)는 세션이 다 올라간 뒤에만 쓴다. 목록에 보이는 세션은 늘 이어받을 수 있다.
//
// 올리기 전에 그림(base64)과 화면용 사본(큰 toolUseResult)을 덜어 낸다. 대화를 이어 가는 데는 필요 없다 (lib/core/slim.mjs).
//
// 원칙: 대화 기록만 옮긴다. 로그인 정보·설정 파일은 절대 건드리지 않는다.
//
// 코드는 기능마다 lib/core/ 아래 파일로 나뉘어 있고, 이 파일은 바깥(CLI·업로더·대시보드·테스트)에 보이는 이름만 다시 내보낸다.

export { CHUNK, FORMAT, PACK } from "./core/format.mjs";
export { CONFIG_PATH, configPath, COMMIT_MESSAGE, loadConfig, DEFAULT_INTERVAL, INTERVAL_MIN, INTERVAL_MAX, parseInterval, intervalLabel, saveInterval, isStamp, saveLang, langInfo, isRemote, newKey, saveConfig } from "./core/config.mjs";
export { KeyChangedError } from "./core/keys.mjs";
export { loadState, stateKey, progressFile, loadProgress, updateProgress } from "./core/state.mjs";
export { encodeProjectDir, NO_TITLE, TITLE_MAX, shownTitle, cleanTitle, TITLE_SOURCES, transcriptTitle, resolveTitle, extractCwd, PREVIEW_TURNS, previewTurns, previewSession, previewLocalFile } from "./core/transcript.mjs";
export { planUnits } from "./core/push.mjs";
export { SLIM_RESULT_MAX, slimLine, slimTranscript } from "./core/slim.mjs";
export { thisDevice, cleanDevice, StoreChangedError, getBaton } from "./core/records.mjs";
export { cleanTomb, cleanRenames, MachineRenamedError, sessionDeletedHelp, machineDeletedHelp, MachineDeletedError, localGone, followRename } from "./core/tombstones.mjs";
export { backupMany, backup } from "./core/backup.mjs";
export { listMachines, listSessions, splitMoved, renameSession, restore, resumeCommand, timeAgo, takeBaton, findSessions } from "./core/sessions.mjs";
export { cleanSettings, getMachineSettings, setMachineSettings, syncOwnSettings } from "./core/machine-settings.mjs";
export { LARGE_BYTES, largeBytes, excludedIds, isExcluded, setExcluded, neverUploaded, storeSize, compactStore } from "./core/maintenance.mjs";
export { deleteSession, deleteMachine } from "./core/delete.mjs";
export { renameMachine } from "./core/rename.mjs";
export { connectCode, parseConnectCode, joinCommand, linkInfo, setup, folderPath, isAbsoluteFolder } from "./core/setup.mjs";
export { rekey } from "./core/rekey.mjs";
export { openStore } from "./stores.mjs";
