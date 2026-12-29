import { openSite } from '@site-kit/content'
import config from '@site-kit/content/examples/library.json' with { type:'json' }

const site=await openSite({...config,storage:{provider:'local',file:':memory:'}},{env:{}})
try {
  await site.createProfile('reader:1',{name:'Lee',fields:{branch:'Central'}})
  await site.createProfile('reader:2',{name:'Sam'})
  const {id}=await site.publish('reader:1','book',{fields:{title:'The Secret Garden',author:'Frances Hodgson Burnett'}})
  const {thread}=await site.messages.send('reader:2',{posting:id,text:'May I borrow this book?'})
  await site.messages.send('reader:1',{thread,text:'Yes, meet at the library.'})
  console.log(await site.postings('book'))
  console.log(await site.messages.conversation('reader:2',thread,true))
} finally {
  await site.close()
}
