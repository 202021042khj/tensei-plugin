// 확인 한 묶음이 통과했다는 줄을 남긴다 (예전 test/unit.mjs·e2e.mjs 의 ok 와 같은 모양).
// node:test 의 테스트 하나 안에서 여러 번 불러도 된다. 실패는 assert 가 알리고, ok 는 어디까지 통과했는지만 보여 준다.
export const ok = (msg) => console.log(`  ✓ ${msg}`);
