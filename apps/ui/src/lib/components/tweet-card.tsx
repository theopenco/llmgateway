import {
	TESTIMONIAL_TWEETS,
	type TestimonialTweet,
	type TestimonialTweetId,
} from "@/lib/testimonials";
import { cn } from "@/lib/utils";

interface TwitterIconProps {
	className?: string;
	[key: string]: unknown;
}
const Twitter = ({ className, ...props }: TwitterIconProps) => (
	<svg
		stroke="currentColor"
		fill="currentColor"
		strokeWidth="0"
		viewBox="0 0 24 24"
		height="1em"
		width="1em"
		xmlns="http://www.w3.org/2000/svg"
		className={className}
		{...props}
	>
		<use href="/landing-icons.svg#twitter" />
	</svg>
);

const Verified = ({ className, ...props }: TwitterIconProps) => (
	<svg
		aria-label="Verified Account"
		viewBox="0 0 24 24"
		className={className}
		{...props}
	>
		<use href="/landing-icons.svg#verified" />
	</svg>
);

const truncate = (str: string, length: number) =>
	str.length <= length ? str : `${str.slice(0, length - 3)}...`;

export const TweetCard = ({
	id,
	className,
}: {
	id: TestimonialTweetId;
	className?: string;
}) => {
	const { author, body }: TestimonialTweet = TESTIMONIAL_TWEETS[id];
	const profileUrl = `https://x.com/${author.handle}`;

	return (
		<div
			className={cn(
				"relative flex w-full h-64 max-w-lg flex-col gap-2 overflow-hidden rounded-lg border p-4 backdrop-blur-md",
				className,
			)}
		>
			<div className="flex flex-row justify-between tracking-tight">
				<div className="flex items-center space-x-2">
					<a href={profileUrl} target="_blank" rel="noreferrer">
						<img
							title={`Profile picture of ${author.name}`}
							alt={author.handle}
							height={48}
							width={48}
							src={author.avatarUrl}
							loading="lazy"
							decoding="async"
							className="overflow-hidden rounded-full border border-transparent"
						/>
					</a>
					<a
						href={profileUrl}
						target="_blank"
						rel="noreferrer"
						className="block"
					>
						<span className="flex items-center whitespace-nowrap font-semibold">
							{truncate(author.name, 20)}
							{author.verified && (
								<Verified className="ml-1 inline size-4 text-[#1d9bf0]" />
							)}
						</span>
						<span className="block text-sm text-gray-600 dark:text-gray-300 transition-all duration-75">
							@{truncate(author.handle, 16)}
						</span>
					</a>
				</div>
				<a href={`${profileUrl}/status/${id}`} target="_blank" rel="noreferrer">
					<span className="sr-only">Link to tweet</span>
					<Twitter className="size-5 items-start text-black dark:text-white transition-all ease-in-out hover:scale-105" />
				</a>
			</div>
			<div className="break-words leading-normal tracking-tighter line-clamp-4 overflow-hidden">
				{body.map((part, idx) =>
					part.href ? (
						<a
							key={idx}
							href={part.href}
							target="_blank"
							rel="noopener noreferrer"
							className="text-sm font-normal text-gray-600 underline underline-offset-2 dark:text-gray-300"
						>
							<span>{part.text}</span>
						</a>
					) : (
						<span key={idx} className="text-sm font-normal">
							{part.text}
						</span>
					),
				)}
			</div>
		</div>
	);
};
