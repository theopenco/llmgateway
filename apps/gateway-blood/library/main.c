/* The program around the gateway built as a library, see build.sh. */
#include <stdio.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

unsigned char gateway_main(void);
int blood_last_trap_code(void);
const char *blood_last_trap_msg(void);

int main(void) {
#ifdef __GLIBC__
	/* Otherwise threads get heaps of their own, and each keeps what its busiest moment took, four times as much in all. */
	mallopt(M_ARENA_MAX, 2);
#endif
	int status = gateway_main();
	/* A function of a library that ends at a trap answers 0, which would read as a good end. */
	if (blood_last_trap_code() == 0) return status;
	const char *said = blood_last_trap_msg();
	fprintf(stderr, "%s\n", said ? said : "trap");
	return 101;
}
