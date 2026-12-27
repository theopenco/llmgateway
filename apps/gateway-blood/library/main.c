/* The program around the gateway built as a library, see build.sh. */
#include <stdio.h>

unsigned char gateway_main(void);
int blood_last_trap_code(void);
const char *blood_last_trap_msg(void);

int main(void) {
	int status = gateway_main();
	/* A function of a library that ends at a trap answers 0, which would read as a good end. */
	if (blood_last_trap_code() == 0) return status;
	const char *said = blood_last_trap_msg();
	fprintf(stderr, "%s\n", said ? said : "trap");
	return 101;
}
