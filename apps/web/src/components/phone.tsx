import screen from '../assets/phone.webp';

const button = 'absolute w-[1.1cqw] bg-[#2b2533]';

/**
 * A screenshot of the dialer inside a drawn phone. Sizes are in cqw (hundredths of the phone's
 * width) so it scales as one piece; beside the text it shrinks to fit short laptop screens.
 */
export function Phone() {
  return (
    <figure className="@container relative isolate mx-auto w-[15.5rem] sm:w-[17.5rem] md:w-[clamp(12.5rem,calc((100svh_-_11rem)*0.4638),18.5rem)]">
      <div
        aria-hidden="true"
        className="absolute top-[45%] left-1/2 -z-10 aspect-square w-[135%] -translate-1/2 rounded-full bg-tint"
      />
      <div aria-hidden="true" className={`${button} top-[15%] -left-[1.1cqw] h-[4.5%] rounded-l-sm`} />
      <div aria-hidden="true" className={`${button} top-[22.5%] -left-[1.1cqw] h-[7.5%] rounded-l-sm`} />
      <div aria-hidden="true" className={`${button} top-[32%] -left-[1.1cqw] h-[7.5%] rounded-l-sm`} />
      <div aria-hidden="true" className={`${button} top-[25%] -right-[1.1cqw] h-[10%] rounded-r-sm`} />
      <div className="rounded-[15.5cqw] bg-[#17141d] p-[3cqw] shadow-[inset_0_0_0_1.5px_#4a4258,0_40px_60px_-30px_rgb(29_25_38/0.55),0_12px_24px_-12px_rgb(29_25_38/0.3)]">
        <div className="relative overflow-hidden rounded-[12.6cqw] bg-band">
          <div
            aria-hidden="true"
            className="flex h-[12cqw] items-center justify-between px-[8.5cqw] text-[4.4cqw] font-semibold text-white"
          >
            <span>9:41</span>
            <span className="flex items-center gap-[1.8cqw]">
              <svg viewBox="0 0 17 11" fill="currentColor" className="h-[3.7cqw]">
                <rect x="0" y="7" width="3" height="4" rx="1" />
                <rect x="4.5" y="5" width="3" height="6" rx="1" />
                <rect x="9" y="2.5" width="3" height="8.5" rx="1" />
                <rect x="13.5" y="0" width="3" height="11" rx="1" />
              </svg>
              <svg viewBox="0 0 24 11" fill="none" className="h-[3.7cqw]">
                <rect x="0.5" y="0.5" width="20" height="10" rx="3" stroke="currentColor" opacity="0.5" />
                <rect x="2" y="2" width="14" height="7" rx="1.5" fill="currentColor" />
                <rect x="22" y="3.5" width="1.5" height="4" rx="0.75" fill="currentColor" opacity="0.5" />
              </svg>
            </span>
          </div>
          <div
            aria-hidden="true"
            className="absolute top-[2.2cqw] left-1/2 h-[8.4cqw] w-[30cqw] -translate-x-1/2 rounded-full bg-black"
          />
          <img
            src={screen}
            width={390}
            height={820}
            alt="The Voko dialer on a phone: an example UK mobile number typed in, $0.039 a minute, and a Call button."
            decoding="async"
            className="block h-auto w-full select-none"
          />
          <div
            aria-hidden="true"
            className="absolute bottom-[2cqw] left-1/2 h-[1.4cqw] w-[34%] -translate-x-1/2 rounded-full bg-ink"
          />
        </div>
      </div>
    </figure>
  );
}
